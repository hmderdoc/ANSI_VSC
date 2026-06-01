// Minimal Buffer polyfill for the webview.
//
// Moebius's libtextmode assumes a Node `Buffer`. In the render/parse path the
// only thing it actually needs is: byte-array indexing (inherited from
// Uint8Array), `subarray`/`slice` that return the same type, and
// `.toString("utf8"|"utf-8")` for reading SAUCE metadata. Subclassing
// Uint8Array gives us all of that — subarray/slice return Buffer instances via
// the default @@species, so chained `bytes.slice(-128).subarray(0,5).toString()`
// works exactly as it does under Node.
//
// esbuild `inject`s this module's `Buffer` export wherever the global `Buffer`
// is referenced (see esbuild.js).

const decoders = {};
function decoderFor(encoding) {
  const label =
    !encoding || encoding === "utf8" || encoding === "utf-8" ? "utf-8" : encoding;
  return decoders[label] || (decoders[label] = new TextDecoder(label));
}

class Buffer extends Uint8Array {
  static from(value, encoding) {
    if (typeof value === "string") {
      return new Buffer(new TextEncoder().encode(value));
    }
    if (value instanceof ArrayBuffer) {
      return new Buffer(new Uint8Array(value));
    }
    return new Buffer(Uint8Array.from(value));
  }

  static alloc(size) {
    return new Buffer(size);
  }

  toString(encoding, start, end) {
    const view =
      start != null || end != null ? this.subarray(start || 0, end) : this;
    return decoderFor(encoding).decode(view);
  }
}

export { Buffer };
