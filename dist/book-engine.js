/* SPDX-License-Identifier: AGPL-3.0-only. Copyright CookNest. Source: https://github.com/encinascarles/cooknest-books-engine */
/* CookNest Books open engine, browser side (docs/proposals/books-engine.md).
 *
 * The book is a list of blocks (a fixed page, a pair of fixed pages, a
 * recipe); every block starts on a new page and is laid out on its own by
 * Vivliostyle (window.vivliostyle, dist/vivliostyle.js), then kept in a cache
 * keyed by its HTML (which carries content, theme, options, language and the
 * engine version). The book is the blocks' pages joined in order: page
 * numbers and the index numbers are written at the end, which is cheap.
 * The same file runs in the user's browser (live preview) and in headless
 * Chromium on the server (print PDF), so both lay out the same way.
 *
 *   var r = CookNestBookEngine.createBookRenderer({ endpoint: "/books-design/engine", key: k,
 *            theme: "herencia", options: {}, lang: "ca", mode: "preview" });
 *   r.on("page-ready", fn); r.on("book-ready", fn);
 *   r.setBook({ bookId: "abc" });          // or { book: {...}, recipes: {...} }
 *   r.updateRecipe("rid", { title: "..." });
 *   r.getPageCount(); r.renderPage(3, element);
 */
(function (global) {
  "use strict";

  var ENGINE_VERSION = "open-7";
  // Layout can differ between browser engines: cached pages are per family
  // (the server's Chromium shares Chrome's and Edge's).
  var FAMILY = (function () {
    var ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    return /Firefox\//.test(ua) ? "gecko" : /Chrome\/|Chromium\//.test(ua) ? "blink" : /AppleWebKit\//.test(ua) ? "webkit" : "other";
  })();
  // Page numbers are laid out as 9100, 9101, ... and written at the end.
  var SENTINEL = 9100;
  // The book's title in a recipe's running head is laid out as this word and
  // written at the end too: a new title then lays out no recipe again.
  var TITLE = "Cnbooktitlemark";

  function apostrophes(s) {
    return s.replace(/([A-Za-z\u00C0-\u00FF])'([A-Za-z\u00C0-\u00FF])/g, "$1\u2019$2");
  }

  /** The forms a title takes in a template's HTML (escaped, with typographic apostrophes), longest first. */
  function titleForms(title) {
    if (!title || title.trim().length < 3) return [];
    var esc = title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    var out = [];
    [esc, apostrophes(esc), title, apostrophes(title), esc.replace(/'/g, "&#39;")].forEach(function (f) {
      if (out.indexOf(f) < 0) out.push(f);
    });
    return out.sort(function (a, b) { return b.length - a.length; });
  }

  function writeTitle(pageEls, title) {
    var shown = apostrophes(title);
    pageEls.forEach(function (el) {
      var walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      var node;
      while ((node = walker.nextNode())) {
        if (node.nodeValue.indexOf(TITLE) >= 0) node.nodeValue = node.nodeValue.split(TITLE).join(shown);
      }
    });
  }

  // ---------------------------------------------------------------- helpers

  function hash(str) {
    // FNV-1a, 52 bits, enough for a cache key.
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      h1 ^= c; h1 = Math.imul(h1, 16777619) >>> 0;
      h2 ^= c; h2 = Math.imul(h2, 2246822519) >>> 0;
    }
    return h1.toString(16) + h2.toString(16);
  }

  function now() {
    return (global.performance && performance.now()) || Date.now();
  }

  function Emitter() {
    this.listeners = {};
  }
  Emitter.prototype.on = function (type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
    return this;
  };
  Emitter.prototype.off = function (type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter(function (f) { return f !== fn; });
  };
  Emitter.prototype.emit = function (type, payload) {
    (this.listeners[type] || []).slice().forEach(function (fn) {
      try { fn(payload); } catch (e) { console.error(e); }
    });
  };

  // Prince-only CSS the open engine reads differently. target-counter needs
  // the anchors in the same document; blocks are laid out apart, so the
  // engine writes the page numbers into data attributes (fillIndexNumbers).
  function openCss(css) {
    return css.replace(/target-counter\(\s*attr\(\s*href\s*\)\s*,\s*page\s*(?:,\s*([a-z-]+)\s*)?\)/g, function (_, style) {
      return style === "decimal-leading-zero" ? "attr(data-oe-page2)" : "attr(data-oe-page)";
    });
  }

  // Vivliostyle ignores text-transform on ::first-letter (Essencial
  // capitalizes every ingredient that way): the engine writes the capital.
  function firstLetterSelectors(css) {
    var out = [];
    css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/([^{}]+?)(?:::|:)first-letter\s*\{[^}]*text-transform\s*:\s*uppercase/g, function (m, sel) {
      sel.split(",").forEach(function (x) { x = x.trim(); if (x && x.indexOf("::") < 0) out.push(x); });
      return m;
    });
    return out;
  }

  function capitalizeFirstLetters(html, selectors, hostDoc) {
    if (!selectors.length) return html;
    var tpl = hostDoc.createElement("template");
    tpl.innerHTML = html;
    var changed = false;
    selectors.forEach(function (sel) {
      var els;
      try { els = tpl.content.querySelectorAll(sel); } catch (e) { return; }
      Array.prototype.forEach.call(els, function (el) {
        var walker = hostDoc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        var node;
        while ((node = walker.nextNode())) {
          var i = node.nodeValue.search(/\S/);
          if (i < 0) continue;
          var up = node.nodeValue.charAt(i).toLocaleUpperCase();
          if (up !== node.nodeValue.charAt(i)) {
            node.nodeValue = node.nodeValue.slice(0, i) + up + node.nodeValue.slice(i + 1);
            changed = true;
          }
          break;
        }
      });
    });
    return changed ? tpl.innerHTML : html;
  }

  function folioFormat(css) {
    return /counter\(\s*page\s*,\s*decimal-leading-zero\s*\)/.test(css) ? "pad2" : "decimal";
  }

  function formatFolio(n, format) {
    return format === "pad2" && n >= 0 && n < 10 ? "0" + n : String(n);
  }

  function blockDocument(head, body, side, extraCss) {
    // A block that opens on a left page gets a throwaway first page.
    var skip = side === "left" ? '<div class="oe-skip" style="height:1px;margin:0;padding:0"></div>' : "";
    var first = side === "left" ? SENTINEL - 1 : SENTINEL;
    return (
      '<!DOCTYPE html><html lang="' + head.language + '"><head><meta charset="utf-8"><style>' + head.css + "</style>" +
      "<style>@page :first{counter-reset:page " + (first - 1) + "}</style>" +
      (extraCss ? "<style>" + extraCss + "</style>" : "") + "</head>" +
      '<body class="' + head.bodyClass + '">' + skip + body + "</body></html>"
    );
  }

  // ------------------------------------------------------- titles that fit

  // A title a theme sizes by its length (covers, spine, section openers,
  // title page) carries data-title-fit ("h": its box's height counts too). Its CSS
  // size is the largest it prints at. When its text, or one word of it that
  // cannot wrap, runs out of the element's box or out of its face's safe area
  // (covers: 6.35 mm from the trim, 12.7 mm on a hard cover, 3.175 mm from a
  // spine fold; interior pages: 10 mm), the size steps down 4 % at a time
  // until it fits; at a fifth of it, words may break. data-title-fit-len="<mm>":
  // the longest line may not pass that length either (a theme that sizes by
  // an estimated length and has no box of that size). data-title-fit-group: the
  // elements of one title (its lines) take the smallest scale of the group.
  // It is measured on the laid-out text with the fonts loaded, in the hidden
  // frame the theme scripts run in (after them), the same way in the browser
  // and on the server's Chromium. A title that fits is not touched. The
  // element then carries data-title-fitted (the scale) instead of data-title-fit, so it
  // is never fitted twice.
  var FIT_ATTR = /\sdata-title-fit(?=[\s=>])/;
  var PX_MM = 96 / 25.4;
  var FIT_STEP = 0.96;
  var FIT_FLOOR = 0.2;

  /** The safe area of the face a title is on, in client pixels (null when it is on none). */
  function fitArea(el) {
    var face = el.closest(".spread-front, .spread-back, .spread-spine, .page");
    if (!face) return null;
    var r = face.getBoundingClientRect();
    var spread = face.closest(".spread");
    var spine = face.classList.contains("spread-spine");
    var cover = !!spread || face.classList.contains("page--cover") || face.classList.contains("page--back-cover");
    var edge = (cover ? (spread && spread.classList.contains("cover-hard") ? 12.7 : 6.35) : 10) * PX_MM;
    var across = spine ? 3.175 * PX_MM : edge;
    return { x0: r.left + across, x1: r.right - across, y0: r.top + edge, y1: r.bottom - edge, spine: spine, cover: cover };
  }

  /** The box of the element's text as laid out (the union of its line boxes). */
  function textRect(el) {
    var range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    var rects = range.getClientRects();
    var out = null;
    for (var i = 0; i < rects.length; i++) {
      var q = rects[i];
      if (!(q.width > 0 && q.height > 0)) continue;
      out = out
        ? { left: Math.min(out.left, q.left), right: Math.max(out.right, q.right), top: Math.min(out.top, q.top), bottom: Math.max(out.bottom, q.bottom) }
        : { left: q.left, right: q.right, top: q.top, bottom: q.bottom };
    }
    return out;
  }

  // vertical: the title is set in a vertical writing mode (its lines run down the page).
  // A negative letter-spacing is taken off after the last glyph too, whose ink still
  // reaches that far (the tail): the line's end is that much further than the browser counts.
  function titleFits(el, area, withHeight, vertical, lenPx) {
    var win = el.ownerDocument.defaultView;
    var cs = win.getComputedStyle(el);
    var tail = Math.max(0, -(parseFloat(cs.letterSpacing) || 0));
    var t = textRect(el);
    if (!t) return true;
    var r = el.getBoundingClientRect();
    var px = function (v) { return parseFloat(v) || 0; };
    // A rotated element (a spine): its box in client pixels is not its own, so its scroll size tells instead.
    var turned = Math.abs(r.width - el.offsetWidth) > 1 || Math.abs(r.height - el.offsetHeight) > 1;
    if (turned) {
      var w = vertical ? [el.scrollHeight, el.clientHeight] : [el.scrollWidth, el.clientWidth];
      if (w[1] > 0 && w[0] > w[1] + 1) return false;
    } else if (el.clientWidth > 0) {
      var box = {
        x0: r.left + px(cs.borderLeftWidth) + px(cs.paddingLeft),
        x1: r.right - px(cs.borderRightWidth) - px(cs.paddingRight),
        y0: r.top + px(cs.borderTopWidth) + px(cs.paddingTop),
        y1: r.bottom - px(cs.borderBottomWidth) - px(cs.paddingBottom),
      };
      if (!vertical && (t.left < box.x0 - 0.5 || t.right > box.x1 + 0.5)) return false;
      if (vertical && (t.top < box.y0 - 0.5 || t.bottom > box.y1 + 0.5)) return false;
    }
    if (withHeight) {
      var h = vertical ? [el.scrollWidth, el.clientWidth] : [el.scrollHeight, el.clientHeight];
      if (h[1] > 0 && h[0] > h[1] + 1) return false;
    }
    // Against its own box the tail is the theme's tight tracking; against the length and the safe area it counts.
    if (vertical) t.bottom += tail;
    else t.right += tail;
    if (lenPx && (vertical ? t.bottom - t.top : t.right - t.left) > lenPx + 0.5) return false;
    if (!area) return true;
    var inX = t.left >= area.x0 - 0.5 && t.right <= area.x1 + 0.5;
    var inY = t.top >= area.y0 - 0.5 && t.bottom <= area.y1 + 0.5;
    // Along its lines; across them too on a cover (a title anchored at the foot grows up to the top),
    // where the line boxes are a little taller than the ink. Interior pages: along the lines only.
    if (area.spine || area.cover) return inX && inY;
    return vertical ? inY : inX;
  }

  function fitTitle(el) {
    var win = el.ownerDocument.defaultView;
    var withHeight = /h/.test(el.getAttribute("data-title-fit") || "");
    var vertical = /^vertical/.test(win.getComputedStyle(el).writingMode || "");
    var lenPx = (parseFloat(el.getAttribute("data-title-fit-len")) || 0) * PX_MM;
    var area = fitArea(el);
    // Every element of the title keeps its proportion (a word set larger inside it too).
    var nodes = [el].concat(Array.prototype.slice.call(el.querySelectorAll("*")));
    var sizes = nodes.map(function (n) { return parseFloat(win.getComputedStyle(n).fontSize) || 0; });
    var fit = {
      el: el,
      scale: 1,
      apply: function (k) {
        fit.scale = k;
        nodes.forEach(function (n, i) { if (sizes[i]) n.style.fontSize = (sizes[i] * k).toFixed(2) + "px"; });
      },
    };
    var fits = function () { return titleFits(el, area, withHeight, vertical, lenPx); };
    // A theme that lets words break anywhere (overflow-wrap: break-word, inherited) would cut
    // "Mammamia!" into "Mammami / a!" rather than overflow: words stay whole while the size
    // steps down, and break only at the floor. A title whose words fit keeps its style as it was.
    var style = el.getAttribute("style");
    var ecs = win.getComputedStyle(el);
    if (ecs.overflowWrap !== "normal" || (ecs.wordBreak !== "normal" && ecs.wordBreak !== "keep-all")) {
      el.style.overflowWrap = "normal";
      el.style.wordBreak = "normal";
      if (fits()) {
        if (style == null) el.removeAttribute("style");
        else el.setAttribute("style", style);
      }
    }
    if (!fits()) {
      var k = 1;
      while (k * FIT_STEP >= FIT_FLOOR) {
        k *= FIT_STEP;
        fit.apply(k);
        if (fits()) break;
      }
      if (!fits()) el.style.overflowWrap = "anywhere";
    }
    return fit;
  }

  function fitDone(fit) {
    fit.el.removeAttribute("data-title-fit");
    fit.el.setAttribute("data-title-fitted", fit.scale.toFixed(3));
  }

  /** Fits every data-title-fit title of a document, once the fonts its titles use have loaded. */
  function fitTitles(doc) {
    var els = Array.prototype.slice.call(doc.querySelectorAll("[data-title-fit]"));
    if (!els.length) return Promise.resolve();
    var win = doc.defaultView;
    var loads = [];
    els.forEach(function (el) {
      [el].concat(Array.prototype.slice.call(el.querySelectorAll("*"))).forEach(function (n) {
        var cs = win.getComputedStyle(n);
        if (doc.fonts && doc.fonts.load) loads.push(doc.fonts.load(cs.fontStyle + " " + cs.fontWeight + " 16px " + cs.fontFamily, n.textContent || "x").catch(function () {}));
      });
    });
    return Promise.all(loads)
      .then(function () { return doc.fonts ? doc.fonts.ready : null; })
      .then(function () {
        var fits = els.map(fitTitle);
        var groups = {};
        fits.forEach(function (f) {
          var g = f.el.getAttribute("data-title-fit-group");
          if (g) groups[g] = Math.min(groups[g] == null ? 1 : groups[g], f.scale);
        });
        fits.forEach(function (f) {
          var g = f.el.getAttribute("data-title-fit-group");
          if (g && groups[g] < f.scale) f.apply(groups[g]);
          fitDone(f);
        });
      });
  }

  // --------------------------------------------------- scripts (pre-pass)

  // Some themes measure text with a script before the page layout (EuroPDF
  // runs them in Chrome before Prince). They run here in a hidden frame,
  // with the fonts loaded, and the resulting DOM is what gets laid out.
  // Titles with data-title-fit are fitted there too, after the scripts.
  // info.complete: the scripts said they were done (not cut by a wait).
  function runScripts(html, hostDoc, info) {
    return new Promise(function (resolve) {
      var frame = hostDoc.createElement("iframe");
      frame.setAttribute("aria-hidden", "true");
      frame.style.cssText = "position:absolute;left:-30000px;top:0;width:1000px;height:1000px;border:0;visibility:hidden";
      var shim = "<script>window.EuroPDF={};</script>";
      frame.srcdoc = html.replace(/<head>/i, function (m) { return m + shim; });
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        var out;
        try {
          var d = frame.contentDocument;
          d.querySelectorAll("script").forEach(function (s) { s.remove(); });
          out = "<!DOCTYPE html>" + d.documentElement.outerHTML;
        } catch (e) {
          out = html;
          if (info) info.complete = false;
        }
        frame.remove();
        resolve(out);
      }
      frame.onload = function () {
        var w = frame.contentWindow;
        var started = Date.now();
        var fonts = w.document.fonts ? w.document.fonts.ready : Promise.resolve();
        fonts.then(function () {
          (function poll() {
            var ready = true;
            try {
              if (w.EuroPDF && typeof w.EuroPDF.readyToRender === "function") ready = !!w.EuroPDF.readyToRender();
            } catch (e) {}
            if (ready && info) info.complete = true;
            if (ready || Date.now() - started > 45000) {
              var fitted;
              try {
                fitted = fitTitles(frame.contentDocument);
              } catch (e) {
                fitted = Promise.resolve();
              }
              fitted.then(finish, finish);
            } else setTimeout(poll, 20);
          })();
        });
      };
      hostDoc.body.appendChild(frame);
      // Generous: on a busy machine a theme's script can take long, and one
      // cut short gives a wrong layout (the waits above end as soon as it is done).
      setTimeout(finish, 90000);
    });
  }

  // ------------------------------------------------------------ Paginator

  /** One Vivliostyle viewer laying out one document at a time. */
  function Paginator(hostDoc) {
    this.doc = hostDoc || document;
    this.viewport = this.doc.createElement("div");
    this.viewport.setAttribute("aria-hidden", "true");
    this.viewport.className = "oe-viewport";
    this.viewport.style.cssText = "position:absolute;left:-40000px;top:0;width:1200px;height:1200px;overflow:hidden";
    this.doc.body.appendChild(this.viewport);
    this.viewer = new global.vivliostyle.CoreViewer(
      { viewportElement: this.viewport, window: this.doc.defaultView },
      { renderAllPages: true, pageViewMode: "singlePage", autoResize: false, zoom: 1, fitToScreen: false }
    );
    this.queue = Promise.resolve();
    this.urls = [];
  }

  /**
   * Lays out one HTML document. Returns detached page elements (the
   * Vivliostyle page containers, styles inline) and, for a measure
   * document, where its end marker sits on the last page (0 to 1).
   */
  // One document at a time; a renderer made with `background: true` (the live
  // book's prefetch of other designs) waits while any other job is waiting,
  // so the book on screen never queues behind it for more than the job in hand.
  Paginator.prototype.layout = function (html, background) {
    var self = this;
    return new Promise(function (resolve, reject) {
      (background ? self.low || (self.low = []) : self.high || (self.high = [])).push({ html: html, resolve: resolve, reject: reject });
      self._pump();
    });
  };
  Paginator.prototype._pump = function () {
    var self = this;
    if (this.busy) return;
    var next = (this.high && this.high.shift()) || (this.low && this.low.shift());
    if (!next) return;
    this.busy = true;
    this._layout(next.html).then(next.resolve, next.reject).then(function () {
      self.busy = false;
      self._pump();
    });
  };

  Paginator.prototype._layout = function (html) {
    var self = this;
    var t0 = now();
    var url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    this.urls.push(url);
    while (this.urls.length > 4) URL.revokeObjectURL(this.urls.shift());
    return new Promise(function (resolve, reject) {
      var viewer = self.viewer;
      var settled = false;
      function onState() {
        if (viewer.readyState !== "complete" || settled) return;
        settled = true;
        cleanup();
        try {
          var tv = now();
          var out = self._harvest(t0);
          out.vivMs = Math.round(tv - t0);
          out.harvestMs = Math.round(now() - tv);
          resolve(out);
        } catch (e) {
          reject(e);
        }
      }
      function onError(payload) {
        var c = payload && payload.content;
        console.warn("[book-engine] vivliostyle:", c && (c.error || (c.messages || []).join(" ")));
      }
      function cleanup() {
        viewer.removeListener("readystatechange", onState);
        viewer.removeListener("error", onError);
      }
      viewer.addListener("readystatechange", onState);
      viewer.addListener("error", onError);
      viewer.loadDocument({ url: url });
      setTimeout(function () {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error("layout timed out"));
        }
      }, 180000);
    });
  };

  Paginator.prototype._harvest = function (t0) {
    var containers = Array.prototype.slice.call(this.viewport.querySelectorAll("[data-vivliostyle-page-container]"));
    containers.forEach(function (c) { c.style.display = "block"; });
    var fill = null;
    var end = this.viewport.querySelector(".measure-end span");
    if (end && containers.length) {
      var last = containers[containers.length - 1];
      var box = last.getBoundingClientRect();
      var bleed = last.querySelector("[data-vivliostyle-bleed-box]");
      var pad = bleed ? parseFloat(bleed.style.paddingTop) || 0 : 0;
      var r = end.getBoundingClientRect();
      var h = box.height - 2 * pad;
      if (h > 0 && last.contains(end)) fill = Math.min(1, Math.max(0, (r.top - box.top - pad) / h));
    }
    var overflow = containers.map(overflowsArea).map(function (o, i) { return o ? i : -1; }).filter(function (i) { return i >= 0; });
    // Vivliostyle sets variables on its viewer (--viv-layoutUnitAdj, used
    // in every font-size it writes); the copies carry them.
    var vivVars = [];
    for (var a = containers[0] && containers[0].parentElement; a && a !== this.viewport.parentElement; a = a.parentElement) {
      for (var k = 0; k < a.style.length; k++) {
        var name = a.style[k];
        if (name.indexOf("--viv-") === 0) vivVars.push([name, a.style.getPropertyValue(name)]);
      }
    }
    var pages = containers.map(function (c) {
      var clone = c.cloneNode(true);
      vivVars.forEach(function (v) { clone.style.setProperty(v[0], v[1]); });
      clone.removeAttribute("data-vivliostyle-page-index");
      clone.removeAttribute("data-vivliostyle-spine-index");
      clone.style.display = "block";
      clone.style.visibility = "visible";
      // Vivliostyle maps font families to its own names (Fnt_N); the clone
      // uses the theme's names, which the host document loads.
      fixSvgRefs(clone);
      clone.querySelectorAll("[style*='Fnt_']").forEach(function (el) {
        el.style.fontFamily = el.style.fontFamily.replace(/Fnt_\d+,\s*/g, "");
      });
      return clone;
    });
    return { pages: pages, fill: fill, overflow: overflow, ms: Math.round(now() - t0) };
  };

  var URL_ATTRS = ["fill", "stroke", "clip-path", "mask", "filter", "marker-start", "marker-mid", "marker-end"];

  /**
   * Vivliostyle points SVG references (fill="url(#tile)") at an anchor it
   * adds inside the target instead of at the target, so patterns, gradients
   * and clips paint nothing. Point them back at the element itself.
   */
  function fixSvgRefs(root) {
    var byViv = {};
    root.querySelectorAll("svg [data-vivliostyle-id]").forEach(function (el) {
      if (el.id) byViv[el.getAttribute("data-vivliostyle-id")] = el.id;
    });
    if (!Object.keys(byViv).length) return;
    root.querySelectorAll("svg *").forEach(function (el) {
      URL_ATTRS.forEach(function (name) {
        var v = el.getAttribute(name);
        if (!v || v.indexOf("viv-id-") < 0) return;
        el.setAttribute(name, v.replace(/url\(\s*["']?#([^"')]+)["']?\s*\)/g, function (m, id) {
          return byViv[id] ? "url(#" + byViv[id] + ")" : m;
        }));
      });
      ["href", "xlink:href"].forEach(function (name) {
        var v = el.getAttribute(name);
        if (v && v.charAt(0) === "#" && byViv[v.slice(1)]) el.setAttribute(name, "#" + byViv[v.slice(1)]);
      });
    });
  }

  /** SVG ids made unique on one page of the book (the same block can print twice, a viewer can hold copies). */
  function uniqueSvgIds(root, suffix) {
    var map = {};
    root.querySelectorAll("svg [id]").forEach(function (el) {
      var id = el.id;
      map[id] = id + "--" + suffix;
      el.id = map[id];
    });
    if (!Object.keys(map).length) return;
    root.querySelectorAll("svg *").forEach(function (el) {
      URL_ATTRS.forEach(function (name) {
        var v = el.getAttribute(name);
        if (!v || v.indexOf("url(") < 0) return;
        el.setAttribute(name, v.replace(/url\(\s*["']?#([^"')]+)["']?\s*\)/g, function (m, id) {
          return map[id] ? "url(#" + map[id] + ")" : m;
        }));
      });
      ["href", "xlink:href"].forEach(function (name) {
        var v = el.getAttribute(name);
        if (v && v.charAt(0) === "#" && map[v.slice(1)]) el.setAttribute(name, "#" + map[v.slice(1)]);
      });
    });
  }

  /**
   * True when visible text runs below the page's content box (content
   * Vivliostyle could not break, like a row or a flex box that does not
   * fragment): Prince would have pushed it to a new page; here it runs into
   * the bottom margin and onto the folio. Text clipped on purpose by an
   * overflow-hidden ancestor, hidden text, or text under 2 px (running-head
   * holders) is not counted.
   *
   * The content box: Vivliostyle draws [data-vivliostyle-page-area] the size
   * of the whole page (margin: -m; border-width: m; transparent), m being the
   * page's @page margins, so its border box is the trim and its content box
   * (minus the computed bottom border and padding) is the usable area, the
   * same rect as [data-vivliostyle-page-area-container]. Flowing text may sit
   * up to OVERFLOW_TOLERANCE_MM below it: Cistell and Essencial pin their
   * nutrition line 0.9 to 1.3 mm below the area on purpose. Until open-7 the
   * limit was the trim: text in the bottom margin or on the folio passed.
   *
   * Text in an absolutely or fixed positioned box is placed by the theme (a
   * QR and its caption in the margin, a folio drawn by a template, a
   * full-page photo's credit): it is held to the trim, as before.
   */
  var OVERFLOW_TOLERANCE_MM = 1.5;
  function overflowsArea(container) {
    var area = container.querySelector("[data-vivliostyle-page-area]");
    if (!area) return false;
    var doc = container.ownerDocument;
    var win = doc.defaultView;
    var box = area.getBoundingClientRect();
    var acs = win.getComputedStyle(area);
    // Computed lengths are CSS px; the rects are in the viewport's (scaled when the viewer zooms).
    var scale = area.offsetHeight ? box.height / area.offsetHeight : 1;
    var pageLimit = box.bottom + 2;
    var inset = (parseFloat(acs.borderBottomWidth) || 0) + (parseFloat(acs.paddingBottom) || 0);
    var limit = box.bottom - inset * scale + OVERFLOW_TOLERANCE_MM * PX_MM * scale;
    var walker = doc.createTreeWalker(area, NodeFilter.SHOW_TEXT);
    var node;
    var range = doc.createRange();
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      var el = node.parentElement;
      if (!el) continue;
      // Position first (cheap); styles only for the few below the area.
      range.selectNodeContents(node);
      var r = range.getBoundingClientRect();
      if (!r.height || r.bottom <= limit) continue;
      var cs = win.getComputedStyle(el);
      if (cs.visibility === "hidden" || parseFloat(cs.fontSize) < 2 || cs.display === "none") continue;
      var clipped = false;
      var placed = false;
      for (var a = el; a && a !== area; a = a.parentElement) {
        var as = win.getComputedStyle(a);
        if (as.position === "absolute" || as.position === "fixed") placed = true;
        if (as.overflow !== "visible" || as.overflowY !== "visible") {
          if (a.getBoundingClientRect().bottom < r.top + 1) { clipped = true; break; }
        }
      }
      if (clipped) continue;
      if (placed && r.bottom <= pageLimit) continue;
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- cache

  function BlockCache(limit) {
    this.limit = limit || 800;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }
  BlockCache.prototype.get = function (key) {
    var v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
      this.hits++;
    } else this.misses++;
    return v;
  };
  BlockCache.prototype.set = function (key, value) {
    this.map.set(key, value);
    while (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
  };

  // ------------------------------------------------------- page numbering

  /** Writes the real page number over the sentinel numbers of a block's pages. */
  function writeFolios(pageEls, firstFolio, firstSentinel, format) {
    pageEls.forEach(function (el) {
      var walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      var node;
      while ((node = walker.nextNode())) {
        if (!/9[0-3]\d\d/.test(node.nodeValue)) continue;
        node.nodeValue = node.nodeValue.replace(/(^|[^\d])(9[0-3]\d\d)(?!\d)/g, function (m, pre, num) {
          var j = Number(num) - firstSentinel;
          if (j < 0 || j > 40) return m;
          return pre + formatFolio(firstFolio + j, format);
        });
      }
    });
  }

  /** Index pages: the page of every anchor they link to, as data attributes. */
  function fillIndexNumbers(html, anchors, format) {
    // Any element with href="#anchor" (Pati puts it on a <span>).
    return html.replace(/<(\w+)\b([^>]*?)href="#([\w-]+)"/g, function (m, tag, attrs, id) {
      var n = anchors[id];
      if (n == null) return m;
      return "<" + tag + attrs + 'data-oe-page="' + n + '" data-oe-page2="' + formatFolio(n, "pad2") + '" href="#' + id + '"';
    });
  }

  // ------------------------------------------------------------- renderer

  function postJson(url, body) {
    return fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data && data.error ? data.error : "HTTP " + res.status);
        return data;
      });
    });
  }

  var shared = { paginator: null, cache: new BlockCache(1200), fontCss: {} };

  // ------------------------------------------------- the browser's own cache

  // Laid-out pages, recipe measures and theme script results kept in this
  // browser's IndexedDB, by the same keys as the server's cache (they carry
  // the engine version and the browser family): a book opened again here is
  // laid out without asking the server. A person's browser only (never the
  // server's print), and never trusted for printing. Each store is emptied
  // when it grows past its limit (rare; everything in it can be laid out again).
  var STORES = { pages: 6000, measure: 20000, prepass: 40, book: 40 };
  var persist = (function () {
    var dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (resolve) {
        try {
          if (!global.indexedDB) return resolve(null);
          var req = global.indexedDB.open("cooknest-books-engine", 2);
          req.onupgradeneeded = function () {
            var db = req.result;
            Object.keys(STORES).forEach(function (n) { if (!db.objectStoreNames.contains(n)) db.createObjectStore(n); });
          };
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { resolve(null); };
          req.onblocked = function () { resolve(null); };
        } catch (e) {
          resolve(null);
        }
      }).then(function (db) {
        if (db) setTimeout(function () { prune(db); }, 5000);
        return db;
      });
      return dbp;
    }
    function prune(db) {
      Object.keys(STORES).forEach(function (name) {
        try {
          var tx = db.transaction(name, "readwrite");
          var os = tx.objectStore(name);
          var c = os.count();
          c.onsuccess = function () { if (c.result > STORES[name]) os.clear(); };
        } catch (e) {}
      });
    }
    function getMany(name, keys) {
      if (!keys.length) return Promise.resolve({});
      return open().then(function (db) {
        if (!db) return {};
        return new Promise(function (resolve) {
          var out = {};
          try {
            var tx = db.transaction(name, "readonly");
            var os = tx.objectStore(name);
            keys.forEach(function (k) {
              var r = os.get(k);
              r.onsuccess = function () { if (r.result != null) out[k] = r.result; };
            });
            tx.oncomplete = function () { resolve(out); };
            tx.onerror = tx.onabort = function () { resolve(out); };
          } catch (e) {
            resolve(out);
          }
        });
      }).catch(function () { return {}; });
    }
    function putMany(name, entries) {
      var keys = Object.keys(entries);
      if (!keys.length) return;
      open().then(function (db) {
        if (!db) return;
        try {
          var tx = db.transaction(name, "readwrite");
          var os = tx.objectStore(name);
          keys.forEach(function (k) { os.put(entries[k], k); });
        } catch (e) {}
      }).catch(function () {});
    }
    return { getMany: getMany, putMany: putMany };
  })();

  function paginator(hostDoc) {
    if (!shared.paginator) shared.paginator = new Paginator(hostDoc);
    return shared.paginator;
  }

  // Laid-out pages draw right only with Vivliostyle's own style sheets in their document: its viewer adds them
  // when it is made (vivliostyle-polyfill-css: the margins it discarded at a page or column top, boxes split across
  // pages, text spacing, list markers; vivliostyle-viewport-css). A book whose every block came from a cache made
  // no viewer, so those margins came back and its pages differed from the same book laid out fresh (Essencial's
  // method 7 mm lower; card t_91ce7fc9). Every book the renderer puts together makes sure they are there.
  function ensureViewerStyles(hostDoc) {
    if (hostDoc.getElementById("vivliostyle-polyfill-css")) return;
    if (!shared.paginator) paginator(hostDoc);
    else if (shared.paginator.doc !== hostDoc) new Paginator(hostDoc);
  }

  // The theme's @font-face rules in the host document, so cloned pages
  // (which name the theme's families) draw with the same files.
  function ensureFonts(hostDoc, css) {
    var faces = css.match(/@font-face\s*\{[^}]*\}/g) || [];
    var key = hash(faces.join(""));
    if (shared.fontCss[key]) return;
    shared.fontCss[key] = true;
    var style = hostDoc.createElement("style");
    style.setAttribute("data-oe-fonts", key);
    style.textContent = faces.join("\n");
    hostDoc.head.appendChild(style);
  }

  /**
   * @param {{endpoint: string, key?: string, theme: string, options?: object, lang?: string,
   *          mode?: "preview"|"print", document?: Document, coverType?: "soft"|"hard"}} config
   */
  function createBookRenderer(config) {
    var cfg = Object.assign({ options: {}, mode: "preview" }, config || {});
    var hostDoc = cfg.document || document;
    // This browser's IndexedDB (above): never on the server, never for print.
    var local = cfg.persist !== false && cfg.key !== "server" && cfg.mode !== "print";
    function localGet(name, keys) { return local ? persist.getMany(name, keys) : Promise.resolve({}); }
    function localPut(name, entries) { if (local) persist.putMany(name, entries); }
    var events = new Emitter();
    var state = {
      partial: null,
      spec: null,
      overrides: {},
      build: 0,
      pages: [],
      blocks: [],
      summary: null,
      content: null,
      timings: null,
      busy: null,
      head: null,
    };

    function url(path) {
      // P1: the key can be a function (the live frame gets its session after it starts).
      var key = typeof cfg.key === "function" ? cfg.key() : cfg.key;
      return cfg.endpoint + path + (key ? (path.indexOf("?") >= 0 ? "&" : "?") + "k=" + encodeURIComponent(key) : "");
    }

    // N17: a host in this page answers the engine's requests here, with the same code as the server
    // (book-host.js): cfg.host is {serves(spec), post(path, body)} or a function that returns it (or null).
    // A stored book, the server's print or a page without it asks the server as before.
    function localHost() {
      var h = typeof cfg.host === "function" ? cfg.host() : cfg.host;
      return h && cfg.mode !== "print" && h.serves(state.spec) ? h : null;
    }
    // P4: cfg.localOnly (a visitor without an account): the server has nothing for it (it refuses: 401), so it is
    // never asked; without a host that serves the book, or when the host fails, the request fails here and the caller
    // tries again once the host has the book.
    function post(path, body) {
      var h = localHost();
      if (!h) return cfg.localOnly ? Promise.reject(new Error("the book is not in this browser yet")) : postJson(url(path), body);
      return Promise.resolve()
        .then(function () { return h.post(path, JSON.parse(JSON.stringify(body))); })
        .catch(function (e) {
          if (cfg.localOnly) throw e;
          // Never a broken book for a bug here: that one request goes to the server, as before N17.
          console.warn("[book-engine] the local host failed, asking the server: " + String((e && e.message) || e));
          return postJson(url(path), body);
        });
    }

    function request() {
      return {
        spec: state.spec,
        overrides: state.overrides,
        theme: cfg.theme,
        options: cfg.options,
        lang: cfg.lang,
        mode: cfg.mode,
      };
    }

    /**
     * Measures the recipes the server has no measure for: every fit of each
     * recipe comes in one answer (inline: the one /book sent with its
     * "measure" status), and they are tried here in order, the first that
     * holds the recipe being its measure. A recipe measured before in this
     * browser is not laid out again. Resolves with the results (the next
     * /book carries them to the server).
     */
    function measure(missing, build, inline) {
      var results = [];
      var fresh = {};
      var known = null;
      function report() { events.emit("measure-progress", { measured: results.length, total: missing.length }); }
      // One answer of documents: each recipe's fits tried in order; the ones whose fits ran out
      // without the recipe fitting (and have more) are asked again from their next fit.
      function round(res, n) {
        if (build !== state.build) return Promise.resolve();
        var head = { css: res.css, bodyClass: res.bodyClass, language: res.language };
        var list = (res.docs || []).filter(function (d) { return d && Array.isArray(d.fits) && d.fits.length; });
        var lookup = known ? Promise.resolve(known) : localGet("measure", list.map(function (d) { return d.hash; }));
        return lookup.then(function (k) {
          known = known || k;
          var again = [];
          var from = null;
          var chain = Promise.resolve();
          list.forEach(function (d) {
            chain = chain.then(function () {
              if (build !== state.build) return;
              var hit = known[d.hash];
              if (hit && typeof hit.span === "number") {
                results.push({ recipeId: d.recipeId, hash: d.hash, span: hit.span, fit: hit.fit, fill: hit.fill, overflow: !!hit.overflow });
                return report();
              }
              function attempt(i) {
                if (i >= d.fits.length) {
                  again.push(d.recipeId);
                  from = from == null ? d.next : Math.min(from, d.next);
                  return;
                }
                var f = d.fits[i];
                var last = f.last === true;
                if (f.reject && !last) return attempt(i + 1);
                // Laid out on the side it prints on: a fit of two pages or more is a spread and always opens on a
                // left page (the generator puts a notes page before it), so its measure opens left too (the
                // throwaway first page is dropped in layoutCached, as the print block's). Until open-7 every fit
                // opened right: a theme that composes page 1 by its side (Revista's photo band) measured another
                // layout than it printed.
                var html = blockDocument(head, f.body, f.fitPages >= 2 ? "left" : "right");
                // Behind the pages on screen (a low-priority layout): measuring never holds the book up.
                return layoutCached(html, /<script/i.test(f.body), local).then(function (out) {
                  if (build !== state.build) return;
                  var count = out.count;
                  // Text cut at the foot of a page: this fit does not fit.
                  if (out.overflow && out.overflow.length && !last) count = Math.max(count, f.fitPages + 1);
                  if (count <= f.fitPages || last) {
                    var r = { recipeId: d.recipeId, hash: d.hash, span: Math.min(Math.max(count, 1), count > f.fitPages ? 4 : 2), fit: f.fit, fill: out.fill, overflow: count > f.fitPages };
                    results.push(r);
                    fresh[d.hash] = { span: r.span, fit: r.fit, fill: r.fill, overflow: r.overflow };
                    return report();
                  }
                  return attempt(i + 1);
                });
              }
              return attempt(0);
            });
          });
          return chain.then(function () {
            if (!again.length || from == null || n > 20 || build !== state.build) return;
            return post("/measure", Object.assign(request(), { recipeIds: again, all: true, from: from })).then(function (next) { return round(next, n + 1); });
          });
        });
      }
      var first = inline && Array.isArray(inline.docs) && inline.docs.length && inline.docs[0].fits ? Promise.resolve(inline) : post("/measure", Object.assign(request(), { recipeIds: missing, all: true }));
      return first
        .then(function (res) { return round(res, 0); })
        .then(function () {
          localPut("measure", fresh);
          return results;
        });
    }

    /** A document laid out, from the cache when its HTML was laid out before. */
    function cacheKey(html) {
      return ENGINE_VERSION + "-" + FAMILY + "-" + hash(html);
    }

    function layoutCached(html, scripts, low) {
      var key = cacheKey(html);
      var hit = shared.cache.get(key);
      if (hit) return Promise.resolve(Object.assign({ cached: true }, hit));
      var prep = scripts || FIT_ATTR.test(html) ? runScripts(html, hostDoc) : Promise.resolve(html);
      return prep
        .then(function (doc) { return paginator(hostDoc).layout(doc, low === true || cfg.background === true); })
        .then(function (out) {
          var pages = out.pages;
          var skipped = /class="oe-skip"/.test(html);
          if (skipped) pages = pages.slice(1);
          var over = (out.overflow || []).map(function (i) { return skipped ? i - 1 : i; }).filter(function (i) { return i >= 0; });
          // The pages as their HTML gives them back, which is what every cache (this browser's, the server's)
          // returns: Chrome writes style values out with 6 significant digits, so a live clone and the same page
          // read back from its HTML could sit 1/64 px apart and a hairline land on another device pixel (Graella;
          // card t_91ce7fc9). Laid out now or taken from a cache, a block draws the same.
          var markup = pages.map(function (el) { return el.outerHTML; });
          pages = pagesFromHtml(markup);
          var value = { pages: pages, count: pages.length, fill: out.fill, overflow: over, ms: out.ms, vivMs: out.vivMs, harvestMs: out.harvestMs };
          shared.cache.set(key, value);
          fresh[key] = value;
          if (local) {
            var entry = {};
            entry[key] = { fill: value.fill, overflow: over, pages: markup };
            localPut("pages", entry);
          }
          return Object.assign({ cached: false }, value);
        });
    }

    // Runs the theme's scripts once over every block (scripts stripped and
    // the first one added at the end), then gives each block its processed
    // HTML. Cached by the whole document.
    var prepassCache = new BlockCache(8);
    // Pages laid out in this page since the last upload to the server's cache.
    var fresh = {};

    /** Page elements from their HTML (a cache's copy of laid-out pages). */
    function pagesFromHtml(list) {
      var tpl = hostDoc.createElement("template");
      tpl.innerHTML = list.join("");
      return Array.prototype.slice.call(tpl.content.children);
    }

    /** Pages the server already has (laid out before, here or in another browser of the same family). */
    function fetchCached(keys) {
      function take(found) {
        var n = 0;
        Object.keys(found || {}).forEach(function (k) {
          if (!found[k] || !Array.isArray(found[k].pages)) return;
          var pages = pagesFromHtml(found[k].pages);
          shared.cache.set(k, { pages: pages, count: pages.length, fill: found[k].fill, overflow: found[k].overflow || [], ms: 0 });
          n++;
        });
        return n;
      }
      var missing = keys.filter(function (k) { return !shared.cache.map.has(k); });
      if (!missing.length) return Promise.resolve(0);
      // This browser's cache first; the server's for what it does not have.
      return localGet("pages", missing).then(function (mine) {
        var n = take(mine);
        stats0.fromLocal += n;
        var rest = missing.filter(function (k) { return !mine[k]; });
        // A person's browser never waits for the server's page cache (N15): browsers no longer upload
        // their pages, so what this one does not have is new and the server has not got it either.
        if (!rest.length || cfg.serverCache === false || local) return n;
        return post("/pages-get", { keys: rest })
          .then(function (res) {
            var found = res.found || {};
            localPut("pages", found);
            return n + take(found);
          })
          .catch(function () { return n; });
      });
    }
    // Pages taken from this browser's cache in the current layout (timings).
    var stats0 = { fromLocal: 0 };

    /** A theme scripts' result over a whole book, from the server (null when it has none). */
    function fetchPrepass(key) {
      return localGet("prepass", [key]).then(function (mine) {
        if (mine[key] && typeof mine[key] === "object") return mine[key];
        if (cfg.serverCache === false || local) return null;
        return post("/prepass-get", { key: key })
          .then(function (res) {
            var found = res && res.found && typeof res.found === "object" ? res.found : null;
            if (found) {
              var e = {};
              e[key] = found;
              localPut("prepass", e);
            }
            return found;
          })
          .catch(function () { return null; });
      });
    }

    function putPrepass(key, byBlock) {
      var e = {};
      e[key] = byBlock;
      localPut("prepass", e);
      if (cfg.serverCache === false || local) return;
      post("/prepass-put", { key: key, blocks: byBlock }).catch(function () {});
    }

    function uploadFresh() {
      var keys = Object.keys(fresh);
      // A person's browser keeps its pages itself (IndexedDB): uploading them loaded the server for little (N15).
      if (local) fresh = {};
      if (!keys.length || cfg.serverCache === false || local) return Promise.resolve();
      var body = {};
      keys.forEach(function (k) {
        body[k] = { fill: fresh[k].fill, overflow: fresh[k].overflow || [], pages: fresh[k].pages.map(function (el) { return el.outerHTML; }) };
      });
      fresh = {};
      return post("/pages-put", { entries: body }).catch(function () {});
    }
    // A recipe as a theme script whose scope is "fixed" sees it: its page
    // sections, empty but for the elements the script reads (scope.keep).
    // shallow: the kept elements without their content (their attributes are what is read).
    function stubOf(html, keep, shallow) {
      var tpl = hostDoc.createElement("template");
      tpl.innerHTML = html;
      var out = [];
      Array.prototype.forEach.call(tpl.content.children, function (el) {
        if (!/^section$/i.test(el.tagName)) return;
        var shell = el.cloneNode(false);
        keep.forEach(function (sel) {
          el.querySelectorAll(sel).forEach(function (k) { shell.appendChild(k.cloneNode(!shallow)); });
        });
        out.push(shell.outerHTML);
      });
      return out.join("");
    }

    // Recipes as the theme scripts last left them, by their own HTML.
    var processed = new BlockCache(3000);
    // Blocks prepared to lay out (makeBook, N18).
    var prepared = new BlockCache(1500);

    function prepassBook(head, blocks, scope, stats) {
      var t0 = now();
      var scripts = [];
      // scope "neighbors" (Pati): the scripts read each recipe and its
      // neighbor, and the fixed pages read the recipes' photos. Only the
      // recipes that changed (and the ones next to them) run again in full;
      // the others are stubs and keep the HTML they had.
      var local = scope && scope.scope === "neighbors";
      var stripped = {};
      blocks.forEach(function (b) {
        stripped[b.index] = b.html.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, function (m, src) {
          if (scripts.indexOf(src) < 0) scripts.push(src);
          return "";
        });
      });
      // full: laid out with the scripts this time; take: whose result is kept.
      // A changed recipe and the ones next to it are kept; one more on each
      // side runs too, so a neighbor paired with that one comes out the same.
      var full = {};
      var take = {};
      var css = hash(head.css) + ":";
      // A recipe as the scripts left it depends on the recipes beside it too
      // (CookNest pairs a left and a right page): its key is its HTML and theirs.
      var pkey = {};
      var recipes = blocks.filter(function (b) { return b.type === "recipe"; });
      recipes.forEach(function (b, k) {
        var prev = recipes[k - 1], next = recipes[k + 1];
        pkey[b.index] = css + (prev ? hash(prev.html) : "") + ":" + (next ? hash(next.html) : "") + ":" + b.html;
      });
      if (local) {
        recipes.forEach(function (b, k) {
          if (processed.map.has(pkey[b.index])) return;
          for (var d = -2; d <= 2; d++) {
            var r = recipes[k + d];
            if (!r) continue;
            full[r.index] = true;
            if (d >= -1 && d <= 1) take[r.index] = true;
          }
        });
      }
      var body = blocks
        .map(function (b) {
          var html = stripped[b.index];
          if (local && b.type === "recipe" && !full[b.index]) {
            // scope.reuse (CookNest with sections): an unchanged recipe goes in as
            // the scripts last left it, reduced to the elements they read
            // (scope.reuse, without content) and marked oe-stub, so a script that
            // reads other recipes (a section opener's photo) still finds what
            // they came to, and lays out only the recipes that changed.
            var kept = scope.reuse && processed.get(pkey[b.index]);
            html = kept ? stubOf(kept, scope.reuse, true).replace(/<section( id="[^"]*")? class="page /g, '<section$1 class="page oe-stub ') : stubOf(html, scope.keep || []);
          }
          return html.replace(/<section( id="[^"]*")? class="page /g, function (m, id) {
            return "<section" + (id || "") + ' data-oe-block="' + b.index + '" class="page ';
          });
        })
        .join("\n");
      var doc =
        '<!DOCTYPE html><html lang="' + head.language + '"><head><meta charset="utf-8"><style>' + head.css + "</style></head>" +
        '<body class="' + head.bodyClass + '">' + body + scripts.map(function (s) { return "<script>" + s + "</script>"; }).join("") + "</body></html>";
      var key = hash(doc);
      var hit = prepassCache.get(key);
      // A book's first layout here (nothing processed yet) asks the server
      // for this whole document's result first: a book seen before, here or in
      // another browser of the same family, does not run the scripts again.
      var first = !processed.map.size;
      var skey = ENGINE_VERSION + "-" + FAMILY + "-" + key;
      var run = hit
        ? Promise.resolve(hit)
        : (first ? fetchPrepass(skey) : Promise.resolve(null)).then(function (found) {
            if (found) {
              if (stats) stats.prepassFromServer = true;
              prepassCache.set(key, found);
              return found;
            }
            var ran = {};
            return runScripts(doc, hostDoc, ran).then(function (out) {
              var parsed = new DOMParser().parseFromString(out, "text/html");
              var byBlock = {};
              Array.prototype.forEach.call(parsed.body.children, function (el) {
                var i = el.getAttribute("data-oe-block");
                if (i == null) return;
                el.removeAttribute("data-oe-block");
                (byBlock[i] = byBlock[i] || []).push(el.outerHTML);
              });
              prepassCache.set(key, byBlock);
              if (first && ran.complete) putPrepass(skey, byBlock);
              return byBlock;
            });
          });
      return run.then(function (byBlock) {
        blocks.forEach(function (b) {
          var original = b.html;
          if (local && b.type === "recipe" && (!full[b.index] || (!take[b.index] && processed.map.has(pkey[b.index])))) b.html = processed.get(pkey[b.index]) || stripped[b.index];
          else if (byBlock[b.index]) b.html = byBlock[b.index].join("\n");
          if (b.type === "recipe") processed.set(pkey[b.index], b.html);
        });
        return Math.round(now() - t0);
      });
    }

    // The blocks around where the reader is (N18), by index: a recipe's block (and the ones beside it), or
    // the blocks holding that page by their expected spans. Empty when the reader is at the start.
    function focusBlocks(blocks) {
      var f = typeof cfg.focus === "function" ? cfg.focus() : null;
      if (!f) return [];
      var at = -1;
      if (f.recipeId) for (var i = 0; i < blocks.length && at < 0; i++) if (blocks[i].recipeId === f.recipeId) at = i;
      if (at < 0 && typeof f.page === "number" && f.page > 2) {
        var p = 0;
        for (var j = 0; j < blocks.length; j++) {
          p += blocks[j].pages || 1;
          if (p > f.page) { at = j; break; }
        }
      }
      if (at < 2) return [];
      var out = [];
      for (var k = at - 1; k <= at + 2; k++) if (k >= 0 && k < blocks.length) out.push(k);
      return out;
    }
    function pendingOf(b, like) {
      var pages = [];
      for (var i = 0; i < (b.pages || 1); i++) {
        var el = hostDoc.createElement("div");
        el.className = "oe-pending";
        el.style.cssText = "position:relative;width:" + (like ? like.style.width : "816px") + ";height:" + (like ? like.style.height : "816px") + ";background:#f3efe9";
        pages.push(el);
      }
      return { block: b, out: { pages: pages, count: pages.length }, sentinel: SENTINEL, key: "pending-" + b.index + "-" + hash(b.html), pending: true };
    }

    // ctl: {cancelled} when this layout may be dropped for a newer answer of the same build (build() below).
    function makeBook(build, res, ctl) {
      // N19: the measured layout (or the same one this browser laid out before), not an estimate: its pages say so.
      var definitive = !ctl || !!ctl.early;
      function gone() { return build !== state.build || !!(ctl && ctl.cancelled); }
      var t0 = now();
      var head = { css: openCss(res.css), bodyClass: res.bodyClass, language: res.language };
      ensureFonts(hostDoc, head.css);
      ensureViewerStyles(hostDoc);
      var format = folioFormat(res.css);
      var forms = titleForms(res.bookTitle || "");
      var blocks = res.blocks.map(function (b, i) {
        var block = Object.assign({ index: i }, b);
        if (b.type === "recipe" && forms.length) {
          var html = b.html;
          forms.forEach(function (f) { html = html.split(f).join(TITLE); });
          if (html !== b.html) {
            block.html = html;
            block.titled = true;
          }
        }
        return block;
      });
      var stats = { laidOut: 0, cached: 0, ms: 0, firstPageMs: null };
      stats0.fromLocal = 0;
      // The page number of each block's first page, from the expected spans;
      // corrected once the real pages are known.
      var includeCovers = res.mode !== "print";
      function folioOf(pageIndex) {
        return includeCovers ? pageIndex : pageIndex + 1;
      }
      var results = new Array(blocks.length);
      // dedication: a book without sections prints its contents on page 1 (with the title and the dedication).
      var indexTypes = { index: 1, section_index: 1, section_cover: 1, dedication: 1 };
      var linked = function (b) { return indexTypes[b.type] && /href="#/.test(b.html); };
      // In book order (N15): the contents are laid out in their place with the page numbers expected so far
      // (the spans the server measured), so the book shows from its first page on as it grows; once every
      // block is laid out they are checked against the real numbers and laid out again only if one changed.
      // N18: the blocks where the reader is (cfg.focus: {recipeId} or {page}) first, then the rest in book
      // order; the rest of the book shows as pending pages until it is laid out (state.partial below).
      var focus = focusBlocks(blocks);
      var order = focus.length ? focus.map(function (i) { return blocks[i]; }).concat(blocks.filter(function (b) { return focus.indexOf(b.index) < 0; })) : blocks;
      // Theme scripts look at the whole book (a run of pages to write in, the
      // section a page falls in): they run once over every block, as EuroPDF
      // runs them over the whole document, and the result is split again.
      var chain = /<script/i.test(res.blocks.map(function (b) { return b.html; }).join("")) ? prepassBook(head, blocks, res.scripts, stats).then(function (ms) { stats.prepassMs = ms; }) : Promise.resolve();
      // The blocks the server has laid out before: the first few at once (the
      // cover shows soon), the rest in one request while those are laid out.
      var rest = null;
      chain = chain.then(function () {
        var keys = blocks.filter(function (b) { return !linked(b); }).map(function (b) { return preparedOf(b, b.html).key; });
        return fetchCached(keys.slice(0, 3)).then(function (n) {
          stats.fromServer = n;
          rest = fetchCached(keys.slice(3)).then(function (m) { stats.fromServer += m; });
        });
      });
      var capitals = firstLetterSelectors(res.css);
      function docOf(b, html) {
        html = capitalizeFirstLetters(html, capitals, hostDoc);
        // Style rules a recipe writes for other pages (Herència sends a
        // section's photo to its opener) reach the fixed pages too.
        return blockDocument(head, html, b.side, b.type === "recipe" ? "" : bookStyles());
      }
      // N18: a block's document and its key, made once per (styles, side, the book's styles for a fixed
      // page, HTML) for every build of this renderer: an edit prepares only the blocks it changed.
      var cssId = null;
      var extraId = null;
      function preparedOf(b, html) {
        if (cssId == null) cssId = hash(head.css) + ":" + hash(res.bodyClass || "");
        var extra = b.type === "recipe" ? "" : extraId || (extraId = hash(bookStyles()));
        var k = cssId + "|" + b.side + "|" + extra + "|" + html;
        var hit = prepared.get(k);
        if (hit) return hit;
        var doc = docOf(b, html);
        var out = { doc: doc, key: cacheKey(doc) };
        prepared.set(k, out);
        return out;
      }
      function layBlock(b, again) {
        if (gone()) return;
        var html = b.html;
        if (linked(b)) html = fillIndexNumbers(html, anchorPages(), format);
        var ready = preparedOf(b, html);
        var doc = ready.doc;
        var key = ready.key;
        if (again && results[b.index] && results[b.index].key === key) return;
        var go = linked(b) ? fetchCached([key]) : b.index < 3 || !rest ? Promise.resolve() : rest;
        return go.then(function () { return layoutCached(doc, false); }).then(function (out) {
          if (gone()) return;
          if (out.cached) stats.cached++;
          else {
            stats.laidOut++;
            stats.vivMs = (stats.vivMs || 0) + (out.vivMs || 0);
            stats.harvestMs = (stats.harvestMs || 0) + (out.harvestMs || 0);
          }
          if (again) stats.contentsAgain = (stats.contentsAgain || 0) + 1;
          results[b.index] = { block: b, out: out, sentinel: SENTINEL, key: key };
          if (out.overflow && out.overflow.length) {
            stats.overflow = (stats.overflow || []).concat([{ block: b.index, type: b.type, recipeId: b.recipeId || null, pages: out.overflow }]);
            console.warn("[book-engine] block " + b.index + " (" + b.type + ") has text below the page area on page(s) " + out.overflow.join(", "));
          }
          if (out.count !== b.pages) {
            console.warn("[book-engine] block " + b.index + " (" + b.type + ") expected " + b.pages + " pages, laid out " + out.count);
          }
          if (stats.firstPageMs == null && b.index === 0) stats.firstPageMs = Math.round(now() - t0);
          events.emit("page-ready", { block: b.index, type: b.type, recipeId: b.recipeId || null, pages: out.count, cached: out.cached });
        });
      }
      order.forEach(function (b) {
        chain = chain.then(function () { return layBlock(b, false); });
      });
      // The contents again with the real page numbers (a cache hit when nothing moved).
      blocks.filter(linked).forEach(function (b) {
        chain = chain.then(function () { return layBlock(b, true); });
      });

      var stylesMemo = null;
      function bookStyles() {
        if (stylesMemo == null) {
          stylesMemo = blocks
            .filter(function (b) { return b.type === "recipe"; })
            .map(function (b) {
              var out = [];
              b.html.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, function (m, css) { out.push(css); return m; });
              return out.join("\n");
            })
            .join("\n");
        }
        return stylesMemo;
      }

      function anchorPages() {
        // Page numbers of the anchors (recipes, sections), from what is laid out so far
        // and the expected spans for the rest.
        var map = {};
        var p = 0;
        blocks.forEach(function (b) {
          var r = results[b.index];
          if (b.anchor) map[b.anchor] = folioOf(p);
          p += r ? r.out.count : b.pages;
        });
        return map;
      }

      // The pages of the blocks laid out so far, from the first one on (a
      // viewer shows the book growing on a first load).
      state.partial = function () {
        var prefix = [];
        for (var i = 0; i < results.length && results[i]; i++) prefix.push(results[i]);
        // The reader's blocks laid out before those in front of them: the whole book, pending pages in the gaps.
        if (!focus.length || prefix.length >= blocks.length || !focus.every(function (k) { return results[k]; })) return join(prefix);
        var like = results[focus[0]].out.pages[0];
        return join(blocks.map(function (b) { return results[b.index] || pendingOf(b, like); }));
      };

      function join(list) {
        // Real page numbers over the sentinels.
        var pages = [];
        list.forEach(function (r) {
          var first = pages.length;
          var els = r.out.pages.map(function (el) { return el.cloneNode(true); });
          writeFolios(els, folioOf(first), r.sentinel, format);
          if (r.block.titled) writeTitle(els, res.bookTitle);
          els.forEach(function (el, j) { uniqueSvgIds(el, "p" + (first + j)); });
          els.forEach(function (el, j) {
            var n = first + j;
            el.setAttribute("data-oe-page", String(n));
            pages.push({
              index: n,
              folio: folioOf(n),
              side: includeCovers ? (n === 0 ? "right" : n % 2 === 1 ? "right" : "left") : n % 2 === 0 ? "right" : "left",
              block: r.block.index,
              type: r.block.type,
              recipeId: r.block.recipeId || null,
              // P2b: a book laid out while its later recipes are still measured: its pages up to the reader's are
              // the definitive ones already (every recipe before them measured; contents left out, they list later pages).
              final: (definitive || (ctl && ctl.exactThrough != null && r.block.index <= ctl.exactThrough && !linked(r.block))) && !r.pending,
              pending: !!r.pending,
              key: r.key + ":" + j + (r.block.titled ? ":" + hash(res.bookTitle) : ""),
              element: el,
            });
          });
        });
        return pages;
      }

      return chain.then(function () {
        if (gone()) return null;
        uploadFresh();
        state.partial = null;
        var pages = join(results);
        stats.ms = Math.round(now() - t0);
        stats.fromLocal = stats0.fromLocal;
        return { pages: pages, stats: stats, head: head };
      });
    }

    // What a /book answer lays out: the same blocks, styles and title lay out the same pages.
    function fingerprint(res) {
      return hash(JSON.stringify([res.css, res.bodyClass, res.blocks, res.bookTitle, res.scripts, res.mode]));
    }

    /**
     * P2b: the recipes to measure before the reader's spread can be definitive (those in front of it and its own,
     * in book order) and the rest; null when the reader is at the end anyway (nothing to gain).
     */
    function readerFirst(missing) {
      var d = (state.spec && state.spec.draft) || {};
      var order = d.hasSections ? (d.sections || []).reduce(function (a, s) { return a.concat(s.recipes || []); }, []) : (d.recipes || []).slice();
      if (!order.length) return null;
      var f = typeof cfg.focus === "function" ? cfg.focus() : null;
      var at = f && f.recipeId ? order.indexOf(f.recipeId) : -1;
      // The reader's recipe and the one after it (the other page of a spread).
      var known = order.slice(0, at + 2);
      var head = missing.filter(function (id) { return known.indexOf(id) >= 0; });
      var rest = missing.filter(function (id) { return known.indexOf(id) < 0; });
      if (!rest.length) return null;
      return { head: head, rest: rest, known: known };
    }

    function build() {
      var my = ++state.build;
      var t0 = now();
      var timings = { started: Date.now() };
      events.emit("build-start", { build: my });
      // The server's answer, measuring first what it has no measure for.
      // A burst of changes (recipes added one after the other): the server is asked once they pause, not
      // for each one (the answers it would have given are dropped anyway, and they load it).
      // (A change within 1 s of the last one is a burst: asked 450 ms after the last change, once.)
      // The same request already on its way (an edit and then its own save) is not asked again.
      var body = request();
      var bodyKey = JSON.stringify(body);
      var same = state.asking && state.asking.key === bodyKey ? state.asking.promise : null;
      var burst = !same && local && now() - (state.lastBuildAt || -1e9) < 1000;
      state.lastBuildAt = now();
      // Answered here (N17), a burst waits much less: nothing loads a server.
      var asked = burst ? new Promise(function (r) { setTimeout(r, localHost() ? 120 : 450); }) : Promise.resolve();
      var fresh = (same || asked.then(function () {
        if (my !== state.build) return null;
        var p = post("/book", body);
        state.asking = { key: bodyKey, promise: p };
        p.then(function () { if (state.asking && state.asking.promise === p) state.asking = null; }, function () { if (state.asking && state.asking.promise === p) state.asking = null; });
        return p;
      })).then(function (res) {
        if (!res || my !== state.build) return null;
        if (res.status !== "measure") return res;
        timings.measureMissing = res.missing.length;
        var tm = now();
        // Recipes to measure (a new book, a list added at once, one recipe added): the book with them at
        // their natural length is laid out meanwhile, so the new pages show in a second or two (N15); since
        // N16 also for a single recipe, which used to wait for its measure and a second /book.
        // (A request of its own, in parallel with measuring: inside the first answer it held the measures up.)
        // N19: laid out here, one or two new recipes are measured at once (their provisional pages are already on
        // screen): an estimated book first cost WebKit 6 s before the measure, and the definitive pages came later.
        var few = localHost() && res.missing.length <= 2;
        // P2b: many to measure (a new value of an option that moves text, a new design): the recipes up to where the
        // reader is first, the book laid out with them (its pages there definitive), then the rest.
        var split = local && localHost() && !few && cfg.estimateFirst !== false ? readerFirst(res.missing) : null;
        if (split) return headFirst(res, split, tm);
        var shown = local && !few && res.missing.length >= 1 && cfg.estimateFirst !== false ? estimate(res.estimate) : null;
        // Laid out here (N17), the estimate answers at once: measuring waits until it is on screen (15 s at
        // most), so the new pages do not queue behind the measures' layouts.
        var first = shown && localHost() ? Promise.race([shown, new Promise(function (r) { setTimeout(r, 15000); })]) : Promise.resolve();
        // The measures go to the server with the next /book (one request, not two).
        var round = function (r, n) {
          if (!r || my !== state.build || r.status !== "measure" || n > 2) return r;
          return measure(r.missing, my, r.measure).then(function (results) {
            if (my !== state.build) return null;
            return post("/book", Object.assign(request(), { measured: results }));
          }).then(function (next) { return round(next, n + 1); });
        };
        return first.then(function () { return round(res, 0); }).then(function (r) {
          timings.measureMs = Math.round(now() - tm);
          return r;
        });
      });
      function headFirst(res, split, tm) {
        var docsOf = function (ids) { return res.measure && Array.isArray(res.measure.docs) ? Object.assign({}, res.measure, { docs: res.measure.docs.filter(function (d) { return ids.indexOf(d.recipeId) >= 0; }) }) : null; };
        var done = [];
        return (split.head.length ? measure(split.head, my, docsOf(split.head)) : Promise.resolve([]))
          .then(function (results) {
            if (my !== state.build) return null;
            done = results || [];
            timings.headMeasureMs = Math.round(now() - tm);
            return post("/book", Object.assign(request(), { measured: done, estimate: true }));
          })
          .then(function (e) {
            if (!e || my !== state.build || e.status !== "ready") return;
            var through = -1;
            e.blocks.forEach(function (b, i) { if (b.type === "recipe" && split.known.indexOf(b.recipeId) >= 0) through = i; });
            if (through < 0) e.blocks.forEach(function (b, i) { if (through < 0 && b.type === "recipe") through = i - 1; });
            est = { cancelled: false, exactThrough: through };
            var mine = est;
            events.emit("estimate-start", { build: my });
            return makeBook(my, e, mine).then(function (b) {
              if (!b || mine.cancelled || my !== state.build) return;
              timings.headMs = Math.round(now() - tm);
              events.emit("estimate-ready", { build: my, pages: b.pages });
            });
          })
          .then(function () {
            if (my !== state.build) return null;
            return split.rest.length ? measure(split.rest, my, docsOf(split.rest)) : [];
          })
          .then(function (rest) {
            if (my !== state.build || rest == null) return null;
            timings.measureMs = Math.round(now() - tm);
            return post("/book", Object.assign(request(), { measured: done.concat(rest) }));
          })
          .then(function (next) {
            if (!next || my !== state.build || next.status !== "measure") return next;
            // What is still missing (a fit asked again): as before.
            return measure(next.missing, my, next.measure).then(function (r) { return post("/book", Object.assign(request(), { measured: r })); });
          });
      }
      // Handled below (lay, or the early layout's fallback): never an unhandled rejection meanwhile.
      fresh.catch(function () {});
      var est = null;
      function estimate(inline) {
        est = { cancelled: false };
        var mine = est;
        events.emit("estimate-start", { build: my });
        return (inline && inline.status === "ready" ? Promise.resolve(inline) : post("/book", Object.assign(request(), { estimate: true })))
          .then(function (e) {
            if (mine.cancelled || my !== state.build || !e || e.status !== "ready") return;
            timings.estimateServerMs = Math.round(now() - t0);
            return makeBook(my, e, mine).then(function (b) {
              if (!b || mine.cancelled || my !== state.build) return;
              timings.estimateMs = Math.round(now() - t0);
              // N18: the whole estimated book, for a viewer that shows it until the measured one is laid out.
              events.emit("estimate-ready", { build: my, pages: b.pages });
            });
          })
          .catch(function () {});
      }
      function adopt(res) {
        state.summary = res.summary;
        state.content = res.content || null;
        state.blocks = res.blocks;
      }
      // The last answer for this same request in this browser (N15): laid out at once, while the
      // server answers; when the server's answer lays out the same, that layout is the book.
      var bookKey = local ? "b-" + ENGINE_VERSION + "-" + hash(JSON.stringify(request())) : null;
      function keep(res) {
        if (!bookKey) return;
        var e = {};
        e[bookKey] = res;
        localPut("book", e);
      }
      function lay(res) {
        if (est) est.cancelled = true;
        if (!res || my !== state.build) return null;
        if (res.status !== "ready") throw new Error("the server could not lay out the book: " + (res.error || res.status));
        adopt(res);
        keep(res);
        timings.serverMs = Math.round(now() - t0);
        return makeBook(my, res, null);
      }
      var early = bookKey ? localGet("book", [bookKey]).then(function (f) { return f[bookKey] || null; }) : Promise.resolve(null);
      var run = early
        .then(function (cached) {
          if (!cached || cached.status !== "ready" || my !== state.build) return fresh.then(lay);
          timings.fromLocal = true;
          // early: the book this browser laid out last time for this same request (definitive pages, N19).
          var ctl = { cancelled: false, early: true };
          adopt(cached);
          var first = makeBook(my, cached, ctl);
          // On screen at once (live-viewer.js "early-ready"); the server's answer below only confirms it.
          first.then(function (b) {
            if (!b || ctl.cancelled || my !== state.build) return;
            state.pages = b.pages;
            state.head = b.head;
            events.emit("early-ready", { pages: b.pages.length });
          });
          return fresh.then(
            function (res) {
              if (!res || my !== state.build) {
                ctl.cancelled = true;
                return null;
              }
              timings.serverMs = Math.round(now() - t0);
              if (res.status === "ready" && fingerprint(res) === fingerprint(cached)) {
                adopt(res);
                keep(res);
                return first;
              }
              // Something changed on the server (a recipe edited elsewhere): laid out again with its answer.
              ctl.cancelled = true;
              timings.stale = true;
              return lay(res);
            },
            function (e) {
              // The server did not answer: the book as this browser last saw it.
              timings.offline = String((e && e.message) || e);
              return first;
            }
          );
        })
        .then(function (book) {
          if (!book || my !== state.build) return null;
          state.pages = book.pages;
          state.head = book.head;
          timings.layout = book.stats;
          timings.totalMs = Math.round(now() - t0);
          state.timings = timings;
          var info = {
            pages: state.pages.length,
            interiorPages: state.pages.length - (cfg.mode === "print" ? 0 : 2),
            summary: state.summary,
            timings: timings,
            cache: { hits: shared.cache.hits, misses: shared.cache.misses, size: shared.cache.map.size },
          };
          events.emit("book-ready", info);
          return info;
        })
        .catch(function (e) {
          events.emit("error", { message: String(e && e.message ? e.message : e) });
          throw e;
        });
      state.busy = run;
      return run;
    }

    var api = {
      on: function (t, fn) { events.on(t, fn); return api; },
      off: function (t, fn) { events.off(t, fn); return api; },
      /** spec: {bookId} for a stored book, or {book, recipes} for one held by the client. */
      setBook: function (spec) {
        state.spec = spec;
        state.overrides = {};
        return build();
      },
      /** Replaces a recipe's data (the fields of a recipes/{id} document) and lays the book out again. */
      updateRecipe: function (id, data) {
        state.overrides[id] = data;
        return build();
      },
      setDesign: function (theme, options) {
        cfg.theme = theme;
        cfg.options = options || {};
        return build();
      },
      refresh: function () { return build(); },
      /** The book, the design or both at once (a live editor), laid out again once. */
      update: function (next) {
        if (next.spec) state.spec = next.spec;
        // A recipe's fields as a form has them, before they are saved (N9); {} clears them.
        if (next.overrides) state.overrides = next.overrides;
        if (next.theme) cfg.theme = next.theme;
        if (next.options) cfg.options = next.options;
        return build();
      },
      getDesign: function () { return { theme: cfg.theme, options: cfg.options }; },
      /** Only measures the recipes the server has no measure for (no layout of the book). */
      // opts.limit: at most that many recipes this time (a server measuring in
      // the background goes a few at a time); missing: how many had none.
      measureBook: function (spec, opts) {
        state.spec = spec;
        var my = ++state.build;
        var limit = (opts && opts.limit) || 0;
        return post("/book", request()).then(function (res) {
          if (res.status !== "measure") return { measured: 0, missing: 0 };
          var some = limit > 0 ? res.missing.slice(0, limit) : res.missing;
          return measure(some, my, limit > 0 ? null : res.measure)
            .then(function (results) { return post("/measured", Object.assign(request(), { results: results })); })
            .then(function () { return { measured: some.length, missing: res.missing.length }; });
        });
      },
      ready: function () { return state.busy || Promise.resolve(null); },
      getPageCount: function () { return state.pages.length; },
      /** While a book is laid out: the pages of its first blocks done so far (null when none is in progress). */
      getPartialPages: function () { return state.partial ? state.partial() : null; },
      getPages: function () { return state.pages; },
      getSummary: function () { return state.summary; },
      getContent: function () { return state.content; },
      getTimings: function () { return state.timings; },
      /** Puts a copy of page i in el, scaled to el's width (or opts.width px). */
      renderPage: function (i, el, opts) {
        var page = state.pages[i];
        if (!page) return null;
        var copy = page.element.cloneNode(true);
        var w = parseFloat(copy.style.width) || 816;
        var target = (opts && opts.width) || el.clientWidth || w;
        var scale = target / w;
        el.innerHTML = "";
        var box = hostDoc.createElement("div");
        box.style.cssText = "position:relative;overflow:hidden;width:" + w * scale + "px;height:" + (parseFloat(copy.style.height) || w) * scale + "px";
        copy.style.transformOrigin = "0 0";
        copy.style.transform = "scale(" + scale + ")";
        copy.style.position = "absolute";
        copy.style.left = "0";
        copy.style.top = "0";
        box.appendChild(copy);
        el.appendChild(box);
        return box;
      },
      /** Every page in el, one after the other (print, and simple viewers). */
      mount: function (el) {
        el.innerHTML = "";
        state.pages.forEach(function (p) {
          el.appendChild(p.element);
        });
      },
      /** Instant color change: CSS variables on every page, before the new layout arrives. */
      previewVars: function (vars) {
        state.pages.forEach(function (p) {
          var box = p.element.querySelector("[data-vivliostyle-page-box]") || p.element;
          Object.keys(vars || {}).forEach(function (k) { box.style.setProperty(k, vars[k]); });
        });
      },
      cacheStats: function () { return { hits: shared.cache.hits, misses: shared.cache.misses, size: shared.cache.map.size }; },
    };
    return api;
  }

  /** Lays out one whole document (a cover spread) and returns its pages. */
  function layoutDocument(html, opts) {
    var hostDoc = (opts && opts.document) || document;
    var scripts = /<script/i.test(html) || FIT_ATTR.test(html);
    var prep = scripts ? runScripts(html, hostDoc) : Promise.resolve(html);
    return prep.then(function (doc) {
      var css = (doc.match(/<style[^>]*>([\s\S]*?)<\/style>/i) || [])[1] || "";
      ensureFonts(hostDoc, css);
      return paginator(hostDoc).layout(doc);
    });
  }

  global.CookNestBookEngine = {
    version: ENGINE_VERSION,
    createBookRenderer: createBookRenderer,
    layoutDocument: layoutDocument,
    _internal: {
      forget: function (pred) { Array.from(shared.cache.map.keys()).forEach(function (k) { if (pred(k)) shared.cache.map.delete(k); }); },
      hash: hash, openCss: openCss, fitTitles: fitTitles, titleFits: titleFits, fitArea: fitArea, textRect: textRect, blockDocument: blockDocument, writeFolios: writeFolios, fillIndexNumbers: fillIndexNumbers },
  };
})(typeof window !== "undefined" ? window : this);
