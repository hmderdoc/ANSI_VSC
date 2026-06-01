// Message protocol between the extension host and the webview.
// Kept in one place so both sides stay in sync.
//
// Binary payloads are carried as base64 strings: VS Code's postMessage
// serialization does not reliably preserve Uint8Array across the host/webview
// boundary (it can arrive as a plain object), so we encode/decode explicitly.

/** Host -> webview */
export type HostToWebview =
  | {
      type: "init";
      uri: string;
      fileName: string;
      /** lower-cased extension including the dot, e.g. ".ans" */
      ext: string;
      /** file contents, base64-encoded */
      bytesB64: string;
      /** columns to assume for headerless .bin files; undefined otherwise */
      columns?: number;
    }
  // Ask the webview to serialize. `format` (a file extension like ".bin")
  // selects the encoder; when omitted the document's own format is used.
  | { type: "getBytes"; requestId: number; format?: string }
  // Routed from VS Code's own undo/redo (Ctrl+Z / Ctrl+Y) via the document's
  // edit event; the webview reverses/replays the matching stroke.
  | { type: "undo" }
  | { type: "redo" };

/** Webview -> host */
export type WebviewToHost =
  | { type: "ready" }
  | { type: "edit" }
  | { type: "info"; text: string }
  | { type: "error"; text: string }
  | { type: "bytes"; requestId: number; bytesB64: string }
  // User clicked the filename in the status bar: prompt for a destination +
  // format and export there.
  | { type: "saveAs" };

export const ANSI_EDITOR_VIEW_TYPE = "moebius.ansiEditor";
export const BIN_EDITOR_VIEW_TYPE = "moebius.ansiEditor.bin";
