#!/usr/bin/env node
// Builds dist/ for the CookNest Books open engine:
//   dist/vivliostyle.js   Vivliostyle Core (AGPL-3.0) as window.vivliostyle, with two
//                         scheduler constants changed (below); source: node_modules/@vivliostyle/core
//   dist/book-engine.js   src/book-engine.js (CookNest, the engine itself)
// CookNest copies these two files into the server function that lays out the
// books and into the editor in the browser.
//   npm ci && node build.js
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const DIST = path.join(__dirname, "dist");
fs.mkdirSync(DIST, { recursive: true });

// Vivliostyle yields to the browser every 25 ms and polls some states every
// 100 ms. A book block is a short document: a longer slice and a 4 ms poll lay
// it out in about half the time (measured with a 250 ms slice: a 60-recipe
// book, 14.5 s to 7.2 s for every block) without blocking the page for long.
// The slice is 100 ms, so an editor on the same thread as the live book never
// waits 200 ms for it; about 6% slower than 250 ms.
const PATCHES = [
  { find: /slice\s*=\s*25([;,])/g, replace: "slice=100$1", expect: 1 },
  { find: /\.sleep\(\s*100\s*\)/g, replace: ".sleep(4)", expect: 5 },
];

const tuning = {
  name: "vivliostyle-tuning",
  setup(build) {
    build.onLoad({ filter: /@vivliostyle[\\/]core[\\/]lib[\\/]vivliostyle\.js$/ }, (args) => {
      let code = fs.readFileSync(args.path, "utf8");
      for (const p of PATCHES) {
        const n = (code.match(p.find) || []).length;
        if (n !== p.expect) throw new Error(`vivliostyle patch ${p.find}: ${n} matches, expected ${p.expect} (new Vivliostyle version?)`);
        code = code.replace(p.find, p.replace);
      }
      return { contents: code, loader: "js" };
    });
  },
};

esbuild
  .build({
    stdin: { contents: 'window.vivliostyle = require("@vivliostyle/core");', resolveDir: __dirname, loader: "js" },
    bundle: true,
    format: "iife",
    outfile: path.join(DIST, "vivliostyle.js"),
    plugins: [tuning],
    logLevel: "warning",
    banner: { js: "/* Vivliostyle Core 2.45.2, AGPL-3.0 (https://github.com/vivliostyle/vivliostyle.js). Changed: scheduler slice 25 to 100 ms, polls 100 to 4 ms (build.js). Source of this build: https://github.com/encinascarles/cooknest-books-engine */" },
  })
  .then(() => {
    fs.copyFileSync(path.join(__dirname, "src/book-engine.js"), path.join(DIST, "book-engine.js"));
    for (const f of fs.readdirSync(DIST)) console.log(`dist/${f} ${fs.statSync(path.join(DIST, f)).size} B`);
  });
