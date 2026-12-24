import * as esbuild from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { resolveBridgeToken } from "../bridge/dist/token.js";

const dir = dirname(fileURLToPath(import.meta.url));
const p = (rel) => resolve(dir, rel);

mkdirSync(p("dist"), { recursive: true });

const common = { bundle: true, target: "es2020", logLevel: "info", legalComments: "none" };

// Main thread: has the `figma` global, no DOM. Single IIFE file, no runtime imports.
await esbuild.build({
  ...common,
  entryPoints: [p("src/code.ts")],
  format: "iife",
  outfile: p("dist/code.js"),
});

// UI iframe: bundle to a string and inline into a self-contained HTML file
// (Figma loads the UI as one HTML document; external scripts are not fetched).
const ui = await esbuild.build({
  ...common,
  entryPoints: [p("src/ui.ts")],
  format: "iife",
  // dist/ is git-ignored; the token never leaves this machine.
  define: { __FIGSPEC_BRIDGE_TOKEN__: JSON.stringify(resolveBridgeToken()) },
  write: false,
});
const js = ui.outputFiles[0].text;
const html = readFileSync(p("src/ui.html"), "utf8").replace("/*__UI_JS__*/", () => js);
writeFileSync(p("dist/ui.html"), html);

console.log("plugin build complete → dist/code.js, dist/ui.html");
