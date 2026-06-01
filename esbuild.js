// Dual esbuild: the extension host (Node/CommonJS) and the webview (browser/IIFE).
// The webview bundle reuses Moebius source from vendor/moebius, so Node-only
// modules it `require()`s are aliased to browser shims or stubs.
//
// We prefer the native `esbuild` (fast) but fall back to `esbuild-wasm` when its
// platform binary doesn't match the running Node — common on mixed arm64/x64
// macOS setups (e.g. VS Code's task shell running an x64 Node under Rosetta).
const fs = require("fs");
const path = require("path");

/** Return a working esbuild module: native if its binary matches, else WASM. */
async function loadEsbuild() {
  try {
    if (process.env.MOEBIUS_FORCE_WASM) {
      throw new Error("forced wasm (MOEBIUS_FORCE_WASM)");
    }
    const esbuild = require("esbuild");
    // Force the native binary to resolve now; throws on an arch mismatch.
    await esbuild.transform("0", {});
    return esbuild;
  } catch (err) {
    console.warn(`[esbuild] native binary unavailable (${err.message.split("\n")[0]}); using esbuild-wasm`);
    const esbuild = require("esbuild-wasm");
    await esbuild.initialize({});
    return esbuild;
  }
}

const watch = process.argv.includes("--watch");
const root = __dirname;
const pkgVersion = require("./package.json").version;

/** Stub module used to neutralise Electron / Node deps that never execute in the webview. */
const emptyShim = path.join(root, "src/webview/shims/empty.js");

/** Minimal Buffer polyfill, injected wherever Moebius source references the global. */
const bufferShim = path.join(root, "src/webview/shims/buffer.js");

// Embed every Moebius font as base64 behind a virtual module so the webview can
// render any font_name without a runtime fetch (the CSP has no connect-src).
// `import { fontBytes } from "virtual:fonts"` -> fontBytes("ibm/CP437.F16").
const fontsPlugin = {
  name: "embed-fonts",
  setup(build) {
    build.onResolve({ filter: /^virtual:fonts$/ }, () => ({
      path: "virtual:fonts",
      namespace: "virtual-fonts",
    }));
    build.onLoad({ filter: /.*/, namespace: "virtual-fonts" }, () => {
      const fontsDir = path.join(root, "vendor/moebius/app/fonts");
      const map = {};
      for (const sub of fs.readdirSync(fontsDir)) {
        const subDir = path.join(fontsDir, sub);
        if (!fs.statSync(subDir).isDirectory()) continue;
        for (const file of fs.readdirSync(subDir)) {
          map[`${sub}/${file}`] = fs
            .readFileSync(path.join(subDir, file))
            .toString("base64");
        }
      }
      const contents = `
        const B64 = ${JSON.stringify(map)};
        const cache = {};
        export function fontBytes(rel) {
          if (!(rel in B64)) return null;
          if (cache[rel]) return cache[rel];
          const bin = atob(B64[rel]);
          const out = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
          return (cache[rel] = out);
        }
        export const FONT_NAMES = Object.keys(B64);
      `;
      return { contents, loader: "js", resolveDir: root };
    });
  },
};

const extensionConfig = {
  entryPoints: [path.join(root, "src/extension.ts")],
  bundle: true,
  outfile: path.join(root, "dist/extension.js"),
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  sourcemap: true,
  logLevel: "info",
  // The vendored Moebius source has harmless duplicate switch cases.
  logOverride: { "duplicate-case": "silent" },
};

const webviewConfig = {
  entryPoints: [path.join(root, "src/webview/main.ts")],
  bundle: true,
  outfile: path.join(root, "dist/webview.js"),
  platform: "browser",
  format: "iife",
  target: "es2020",
  sourcemap: true,
  logLevel: "info",
  // Moebius source assumes a CommonJS + Node-ish world. Map the bits that don't
  // exist in a webview onto browser equivalents or inert stubs.
  alias: {
    path: "path-browserify",
    fs: emptyShim,
    electron: emptyShim,
    "@electron/remote": emptyShim,
    "discord-rpc": emptyShim,
    "discord.js": emptyShim,
    ws: emptyShim,
  },
  define: {
    global: "globalThis",
    __MOEBIUS_VERSION__: JSON.stringify(pkgVersion),
  },
  // Embed all Moebius fonts (see fontsPlugin) so the webview never fetches them.
  plugins: [fontsPlugin],
  // Provide a Node-style `Buffer` global to the vendored parsing code.
  inject: [bufferShim],
  // The vendored Moebius source has harmless duplicate switch cases.
  logOverride: { "duplicate-case": "silent" },
};

async function run() {
  const esbuild = await loadEsbuild();
  if (watch) {
    const ctxExt = await esbuild.context(extensionConfig);
    const ctxWeb = await esbuild.context(webviewConfig);
    await Promise.all([ctxExt.watch(), ctxWeb.watch()]);
    console.log("[esbuild] watching extension + webview...");
  } else {
    await Promise.all([
      esbuild.build(extensionConfig),
      esbuild.build(webviewConfig),
    ]);
    console.log("[esbuild] build complete");
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
