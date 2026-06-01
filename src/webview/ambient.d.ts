// Type declarations for build-time virtual modules that TypeScript can't
// resolve on its own. (The vendored libtextmode.js is resolved and
// type-inferred directly by TypeScript via allowJs, so it needs no declaration.)

// Provided by esbuild's fontsPlugin (see esbuild.js): every Moebius font,
// embedded as base64 and decoded on demand.
declare module "virtual:fonts" {
  /** Font bitmask bytes for a path like "ibm/CP437.F16", or null if not embedded. */
  export function fontBytes(rel: string): Uint8Array | null;
  /** All embedded font paths. */
  export const FONT_NAMES: string[];
}
