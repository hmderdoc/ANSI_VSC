// Moebius-style ANSI editor webview.
//
// Layout mirrors Moebius: a left sidebar (current fg/bg colour pair, one shared
// palette where left-click sets fg and right-click sets bg, then the tool
// icons), a contextual top panel that changes with the active tool, the editing
// canvas in the centre, a preview pane on the right, and a bottom status bar.
//
// Tools: brush, line, rectangle, ellipse, fill, sample. The brush/line/shape
// tools draw in one of two resolutions chosen in the top panel — Half Block
// (columns × rows*2 pixels, the staple ANSI technique) or Character (stamp the
// chosen glyph). The brush also offers Shading / Replace / Blink / Colorize, and
// rectangle/ellipse offer Outline / Filled. You can also type at a text cursor.
//
// Each completed action is one undo unit: it posts `edit` (VS Code marks dirty +
// records undo) and we reverse/replay on `undo`/`redo`. Save re-serializes via
// the matching Moebius encoder. All Moebius fonts are embedded at build time.
import type { HostToWebview, WebviewToHost } from "../protocol";
import {
  read_bytes,
  render,
  encode_as_ansi,
  encode_as_bin,
  encode_as_xbin,
  unicode_to_cp437,
  convert_ega_to_style,
  resize_canvas,
  new_document,
  flip_code_x,
} from "../../vendor/moebius/app/libtextmode/libtextmode";
import { bytes_to_blocks } from "../../vendor/moebius/app/libtextmode/textmode";
import { fontBytes } from "virtual:fonts";
import { fontRelPath } from "./fonts";
import {
  lineCoords,
  rectFilledCoords,
  rectOutlineCoords,
  ellipseFilledCoords,
  ellipseOutlineCoords,
  floodFill,
  cellsMatch,
  extractBlocks,
  type Pt,
} from "./tools";
import { getHalfBlock, setHalfBlock, type At, type Change } from "./halfblock";
import { looksLikeCtrlA, ctrlaToAnsi, ansiToCtrla } from "./ctrla";

declare function acquireVsCodeApi(): {
  postMessage(msg: WebviewToHost): void;
  getState(): unknown;
  setState(state: unknown): void;
};
/** Extension version, injected at build time (see esbuild.js). */
declare const __MOEBIUS_VERSION__: string;
const vscodeApi = acquireVsCodeApi();
const post = (msg: WebviewToHost) => vscodeApi.postMessage(msg);

// --- parsed-document shape (libtextmode is untyped JS) ---
interface Block {
  code: number;
  fg: number;
  bg: number;
  fg_rgb?: { r: number; g: number; b: number };
  bg_rgb?: { r: number; g: number; b: number };
}
interface RenderDoc {
  columns: number;
  rows: number;
  font_name: string;
  ice_colors: boolean;
  use_9px_font: boolean;
  c64_background?: number;
  palette: { r: number; g: number; b: number }[];
  data: Block[];
  bytes?: Uint8Array;
  font_bytes?: Uint8Array;
}
interface MoebiusFont {
  width: number;
  height: number;
  draw(ctx: CanvasRenderingContext2D, block: Block, x: number, y: number, c64?: number): void;
}

interface CellChange {
  i: number;
  before: Block;
  after: Block;
}
interface DocSnapshot {
  columns: number;
  rows: number;
  data: Block[];
}
type UndoEntry =
  | { kind: "cells"; changes: CellChange[] }
  | { kind: "setting"; key: "ice_colors" | "use_9px_font"; before: boolean; after: boolean }
  | { kind: "resize"; before: DocSnapshot; after: DocSnapshot };

type Tool = "brush" | "line" | "rectangle" | "ellipse" | "fill" | "sample" | "select";
type Mode = "halfBlock" | "char" | "shading" | "replace" | "blink" | "colorize";
type Fill = "outline" | "filled";

interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface Blocks {
  columns: number;
  rows: number;
  data: Block[];
}

window.addEventListener("error", (e) => {
  post({ type: "error", text: `webview error: ${e.message}` });
  showError(e.message);
});
window.addEventListener("unhandledrejection", (e) => {
  post({ type: "error", text: `webview rejection: ${String(e.reason)}` });
  showError(String(e.reason));
});

const root = document.getElementById("moebius-root")!;

// --- state ---
let currentBytes: Uint8Array = new Uint8Array();
let ext = "";
let fileName = "";
let columnsHint: number | undefined;
let writeSauce = true; // write a SAUCE record on save (required for .bin/.xb to reload at the right size)
let isCtrlA = false; // file is Synchronet Ctrl-A encoded (.asc/.msg)

let doc: RenderDoc | null = null;
let font: MoebiusFont | null = null;
let ctx: CanvasRenderingContext2D | null = null;
let artCanvas: HTMLCanvasElement | null = null;
let overlay: HTMLCanvasElement | null = null;
let overlayCtx: CanvasRenderingContext2D | null = null;
let previewFull: HTMLCanvasElement | null = null;

let tool: Tool = "brush";
let mode: Mode = "halfBlock";
let shapeFill: Fill = "filled";
let colorizeFg = true;
let colorizeBg = true;
let brushSize = 1;
let mirror = false; // mirror-draw horizontally across the canvas centre
let selFg = 7;
let selBg = 0;
let selCode = 219;

// selection + clipboard
let selection: Rect | null = null;
let selecting = false;
let clipboard: Blocks | null = null;
let pasteMode = false;
let hoverCell: PointerCell | null = null;

const undoStack: UndoEntry[] = [];
const redoStack: UndoEntry[] = [];
let recordMap: Map<number, CellChange> | null = null;

// gesture state
let actionButton = 0; // 0 = left/fg, 2 = right/bg
let lastPoint: PointerCell | null = null;
let dragStart: PointerCell | null = null;
let dragCur: PointerCell | null = null;

// text cursor
const cursor = { x: 0, y: 0 };
let cursorOn = true;

// DOM refs
let topPanel: HTMLElement | null = null;
let pickerPopup: HTMLElement | null = null;
let charButtonCanvas: HTMLCanvasElement | null = null;
const fgPreview = document.createElement("canvas");
const bgPreview = document.createElement("canvas");
const swatches: HTMLButtonElement[] = [];
const toolButtons = new Map<Tool, HTMLButtonElement>();
let statusBar: HTMLElement | null = null;

interface PointerCell {
  cellX: number;
  cellY: number;
  halfY: number;
}

// --- host messages ---
window.addEventListener("message", (event: MessageEvent<HostToWebview>) => {
  const msg = event.data;
  switch (msg.type) {
    case "init":
      currentBytes = fromBase64(msg.bytesB64);
      ext = msg.ext;
      fileName = msg.fileName;
      columnsHint = msg.columns;
      void renderDocument(msg);
      break;
    case "getBytes":
      post({ type: "bytes", requestId: msg.requestId, bytesB64: toBase64(serialize(msg.format)) });
      break;
    case "undo":
      void undo();
      break;
    case "redo":
      void redo();
      break;
  }
});

type InitMsg = Extract<HostToWebview, { type: "init" }>;

async function renderDocument(msg: InitMsg) {
  doc = font = ctx = artCanvas = overlay = overlayCtx = previewFull = null;
  undoStack.length = redoStack.length = 0;
  recordMap = null;
  dragStart = dragCur = lastPoint = null;
  cursor.x = cursor.y = 0;
  writeSauce = true;
  // Detect Synchronet Ctrl-A (not for the binary formats .bin/.xb, whose raw
  // bytes can contain 0x01).
  isCtrlA = ext !== ".bin" && ext !== ".xb" && looksLikeCtrlA(currentBytes);
  try {
    // .bin has no header: parse it ourselves (reads SAUCE dimensions directly
    // with plain byte math). Ctrl-A files are translated to ANSI first. Other
    // formats go through Moebius's read_bytes.
    let parsed: RenderDoc;
    if (ext === ".bin") {
      parsed = parseBinDoc(currentBytes, columnsHint);
    } else if (isCtrlA) {
      const ansi = ctrlaToAnsi(currentBytes);
      parsed = read_bytes(Buffer.from(ansi), "ctrl-a.ans") as unknown as RenderDoc;
    } else {
      parsed = read_bytes(Buffer.from(currentBytes), msg.fileName) as unknown as RenderDoc;
    }
    if (!parsed.font_bytes) {
      parsed.font_bytes =
        fontBytes(fontRelPath(parsed.font_name)) ?? fontBytes("ibm/CP437.F16") ?? undefined;
    }
    await mount(parsed);
    post({ type: "info", text: `rendered ${parsed.columns}x${parsed.rows}` });
  } catch (err) {
    showSummary(msg, err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err));
    post({ type: "error", text: `render failed: ${String(err)}` });
  }
}

/** Read a NUL/space-terminated ASCII field out of a byte range. */
function asciiField(s: Uint8Array, off: number, len: number): string {
  let out = "";
  for (let i = 0; i < len; i++) {
    const c = s[off + i];
    if (c === 0) {
      break;
    }
    out += String.fromCharCode(c);
  }
  return out.replace(/\s+$/, "");
}

/**
 * Parse a .bin (raw textmode: 2 bytes/cell, no header) into a doc. Reads the
 * trailing SAUCE record directly (dimensions, iCE flag, font, metadata); if
 * there's no SAUCE, falls back to the given width (or Moebius's 160 default),
 * which the user can correct via the status-bar resize. Done with plain byte
 * math so it behaves identically in Node and the webview (no Buffer/encoding).
 */
function parseBinDoc(bytes: Uint8Array, columnsFallback?: number): RenderDoc {
  let columns = 0;
  let filesize = bytes.length;
  let iceColors = false;
  let fontName = "IBM VGA";
  let title = "";
  let author = "";
  let group = "";
  let date = "";

  if (bytes.length >= 128) {
    const s = bytes.subarray(bytes.length - 128);
    const isSauce =
      s[0] === 0x53 && s[1] === 0x41 && s[2] === 0x55 && s[3] === 0x43 && s[4] === 0x45 && s[5] === 0x30 && s[6] === 0x30;
    if (isSauce) {
      const declared = (s[90] | (s[91] << 8) | (s[92] << 16) | (s[93] << 24)) >>> 0;
      const datatype = s[94];
      const numComments = s[104];
      iceColors = (s[105] & 0x01) === 1;
      fontName = asciiField(s, 106, 22) || "IBM VGA";
      title = asciiField(s, 7, 35);
      author = asciiField(s, 42, 20);
      group = asciiField(s, 62, 20);
      date = asciiField(s, 82, 8);
      if (datatype === 5) {
        columns = s[95] * 2; // BIN: TInfo1 byte holds columns/2
      }
      filesize =
        declared > 0
          ? declared
          : bytes.length - 128 - 1 - (numComments > 0 ? numComments * 64 + 5 : 0);
    }
  }

  if (columns < 1) {
    columns = columnsFallback && columnsFallback > 0 ? columnsFallback : 160;
  }
  filesize = Math.max(0, Math.min(filesize, bytes.length));
  const rows = Math.max(1, Math.round(filesize / 2 / columns) || 1);
  const need = columns * rows * 2;
  const art = new Uint8Array(need);
  art.set(bytes.subarray(0, Math.min(need, filesize || bytes.length)));
  const data = bytes_to_blocks({ columns, rows, bytes: art }) as Block[];
  return (new_document as (opts: unknown) => unknown)({
    columns,
    rows,
    data,
    font_name: fontName,
    ice_colors: iceColors,
    title,
    author,
    group,
    date,
  }) as RenderDoc;
}

/** Render the doc to a fresh canvas and (re)build the whole UI. */
async function mount(parsed: RenderDoc) {
  const result = await render(parsed);
  doc = parsed;
  font = result.font as MoebiusFont;
  artCanvas = result.canvas;
  ctx = artCanvas.getContext("2d");
  buildUi();
  updatePreviewFull();
}

/** Re-render only the canvas (after a font/ice setting change), keep undo stacks. */
async function rerender() {
  if (!doc) {
    return;
  }
  doc.font_bytes =
    fontBytes(fontRelPath(doc.font_name)) ?? fontBytes("ibm/CP437.F16") ?? undefined;
  const result = await render(doc);
  font = result.font as MoebiusFont;
  artCanvas = result.canvas;
  ctx = artCanvas.getContext("2d");
  rebuildCenter();
  updatePreviewFull();
  refreshStatus();
}

// --- layout ------------------------------------------------------------

function buildUi() {
  if (!doc || !font || !artCanvas) {
    return;
  }
  root.className = "m-app";
  root.innerHTML = "";
  topPanel = el("div", "m-top");
  const body = el("div", "m-main");
  body.append(buildSidebar(), buildCenter(), buildRight());
  statusBar = el("div", "m-statusbar");
  root.append(topPanel, body, statusBar);
  selectTool(tool);
  refreshSwatches();
  refreshStatus();
}

function buildSidebar(): HTMLElement {
  const side = el("div", "m-left");

  // current colour pair (fg over bg)
  const colors = el("div", "m-current-colors");
  for (const c of [bgPreview, fgPreview]) {
    c.width = 26;
    c.height = 26;
  }
  bgPreview.className = "m-cc-bg";
  fgPreview.className = "m-cc-fg";
  colors.append(bgPreview, fgPreview);
  side.appendChild(colors);

  // single palette: 2 columns x 8 rows; left = fg, right = bg
  const pal = el("div", "m-swatches");
  swatches.length = 0;
  for (let i = 0; i < 16; i++) {
    const b = document.createElement("button");
    b.className = "m-swatch";
    b.style.background = convert_ega_to_style(doc!.palette[i]);
    b.title = `Colour ${i} — left-click fg, right-click bg`;
    b.addEventListener("click", () => setColor(i, false));
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      setColor(i, true);
    });
    pal.appendChild(b);
    swatches.push(b);
  }
  side.appendChild(pal);

  side.appendChild(el("div", "m-sep"));

  // tool icons
  const toolDefs: [Tool, string, string][] = [
    ["select", "⬚", "Select (marquee)"],
    ["brush", "✎", "Brush"],
    ["line", "╱", "Line"],
    ["rectangle", "▭", "Rectangle"],
    ["ellipse", "◯", "Ellipse"],
    ["fill", "▩", "Fill"],
  ];
  toolButtons.clear();
  for (const [t, icon, title] of toolDefs) {
    side.appendChild(makeToolButton(t, icon, title));
  }
  side.appendChild(el("div", "m-sep"));
  side.appendChild(makeToolButton("sample", "⊙", "Sample / eyedropper"));
  return side;
}

function makeToolButton(t: Tool, icon: string, title: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = "m-tool";
  b.textContent = icon;
  b.title = title;
  b.addEventListener("click", () => selectTool(t));
  toolButtons.set(t, b);
  return b;
}

function buildCenter(): HTMLElement {
  const center = el("div", "m-center");
  const wrap = el("div", "m-art-wrap");
  artCanvas!.className = "m-art";
  overlay = document.createElement("canvas");
  overlay.className = "m-overlay";
  overlay.width = artCanvas!.width;
  overlay.height = artCanvas!.height;
  overlayCtx = overlay.getContext("2d");
  wrap.append(artCanvas!, overlay);
  center.appendChild(wrap);
  attachPointer(overlay);
  return center;
}

/** Replace just the canvas pair (after rerender) without rebuilding the chrome. */
function rebuildCenter() {
  const wrap = root.querySelector(".m-art-wrap");
  if (!wrap || !artCanvas) {
    return;
  }
  wrap.innerHTML = "";
  artCanvas.className = "m-art";
  overlay = document.createElement("canvas");
  overlay.className = "m-overlay";
  overlay.width = artCanvas.width;
  overlay.height = artCanvas.height;
  overlayCtx = overlay.getContext("2d");
  wrap.append(artCanvas, overlay);
  attachPointer(overlay);
  renderOverlay();
}

function buildRight(): HTMLElement {
  const right = el("div", "m-right");
  right.appendChild(label("Preview"));
  previewFull = document.createElement("canvas");
  previewFull.className = "m-preview-full";
  right.appendChild(previewFull);
  return right;
}

// --- contextual top panel ---------------------------------------------

function refreshTopPanel() {
  if (!topPanel) {
    return;
  }
  topPanel.innerHTML = "";
  if (tool === "sample") {
    topPanel.appendChild(span("m-hint", "Click a cell to pick up its glyph and colours."));
    return;
  }
  if (tool === "fill") {
    topPanel.appendChild(span("m-hint", "Click to flood-fill with the current glyph + colours."));
    return;
  }
  if (tool === "select") {
    const hasSel = selection !== null;
    const hasClip = clipboard !== null;
    topPanel.append(
      actionButtonEl("Copy", !hasSel, () => copySelection()),
      actionButtonEl("Cut", !hasSel, () => cutSelection()),
      actionButtonEl("Delete", !hasSel, () => deleteSelection()),
      actionButtonEl(pasteMode ? "Pasting…" : "Paste", !hasClip, () => startPaste()),
      el("div", "m-sep-v"),
      actionButtonEl("Select All", false, () => selectAll())
    );
    topPanel.appendChild(
      span("m-hint", " Drag to select; Ctrl+C/X/V, Delete, Esc to cancel.")
    );
    return;
  }
  // brush + shapes share the draw-mode buttons
  const modes: [Mode, string][] =
    tool === "brush"
      ? [
          ["halfBlock", "Half Block"],
          ["char", "Char"],
          ["shading", "Shading"],
          ["replace", "Replace"],
          ["blink", "Blink"],
          ["colorize", "Colorize"],
        ]
      : [
          ["halfBlock", "Half Block"],
          ["char", "Char"],
        ];
  for (const [m, lbl] of modes) {
    const b = modeButton(lbl, mode === m, () => {
      mode = m;
      refreshTopPanel();
    });
    if (m === "char") {
      // show the chosen glyph on/after the button and open the picker on click
      charButtonCanvas = document.createElement("canvas");
      charButtonCanvas.width = font!.width;
      charButtonCanvas.height = font!.height;
      charButtonCanvas.className = "m-char-swatch";
      charButtonCanvas.title = "Choose character";
      charButtonCanvas.addEventListener("click", (e) => {
        e.stopPropagation();
        mode = "char";
        toggleCharPicker();
        refreshTopPanel();
      });
      redrawCharSwatch();
      const group = el("div", "m-mode-group");
      group.append(b, charButtonCanvas);
      topPanel.appendChild(group);
      continue;
    }
    topPanel.appendChild(b);
  }
  if (mode === "colorize" && tool === "brush") {
    topPanel.appendChild(
      modeButton("fg", colorizeFg, () => {
        colorizeFg = !colorizeFg;
        refreshTopPanel();
      })
    );
    topPanel.appendChild(
      modeButton("bg", colorizeBg, () => {
        colorizeBg = !colorizeBg;
        refreshTopPanel();
      })
    );
  }
  if (tool === "rectangle" || tool === "ellipse") {
    topPanel.appendChild(el("div", "m-sep-v"));
    topPanel.appendChild(
      modeButton("Outline", shapeFill === "outline", () => {
        shapeFill = "outline";
        refreshTopPanel();
      })
    );
    topPanel.appendChild(
      modeButton("Filled", shapeFill === "filled", () => {
        shapeFill = "filled";
        refreshTopPanel();
      })
    );
  }
  if (tool === "brush") {
    const stepper = el("div", "m-stepper");
    stepper.append(
      span("m-tool-label", "Size"),
      modeButton("−", false, () => {
        brushSize = Math.max(1, brushSize - 1);
        refreshTopPanel();
      }),
      span("m-stepper-val", `${brushSize}×${brushSize}`),
      modeButton("+", false, () => {
        brushSize = Math.min(9, brushSize + 1);
        refreshTopPanel();
      })
    );
    topPanel.appendChild(stepper);
  }
}

function actionButtonEl(text: string, disabled: boolean, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = "m-mode-btn";
  b.textContent = text;
  b.disabled = disabled;
  b.addEventListener("click", onClick);
  return b;
}

function modeButton(text: string, active: boolean, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = "m-mode-btn" + (active ? " sel" : "");
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}

// --- character picker popup -------------------------------------------

function toggleCharPicker() {
  if (pickerPopup) {
    pickerPopup.remove();
    pickerPopup = null;
    return;
  }
  if (!font) {
    return;
  }
  pickerPopup = el("div", "m-picker-popup");
  const c = document.createElement("canvas");
  c.width = font.width * 16;
  c.height = font.height * 16;
  c.className = "m-picker";
  const pctx = c.getContext("2d")!;
  for (let code = 0; code < 256; code++) {
    font.draw(pctx, { code, fg: selFg, bg: selBg }, (code % 16) * font.width, Math.floor(code / 16) * font.height);
  }
  const sx = (selCode % 16) * font.width;
  const sy = Math.floor(selCode / 16) * font.height;
  pctx.strokeStyle = "#fff";
  pctx.strokeRect(sx + 0.5, sy + 0.5, font.width - 1, font.height - 1);
  c.addEventListener("click", (e) => {
    const { x, y } = canvasCoords(c, e);
    const col = Math.floor(x / font!.width);
    const rown = Math.floor(y / font!.height);
    if (col >= 0 && col < 16 && rown >= 0 && rown < 16) {
      selCode = rown * 16 + col;
      redrawCharSwatch();
      toggleCharPicker();
    }
  });
  pickerPopup.appendChild(c);
  root.appendChild(pickerPopup);
}

function redrawCharSwatch() {
  if (charButtonCanvas && font) {
    font.draw(charButtonCanvas.getContext("2d")!, { code: selCode, fg: selFg, bg: selBg }, 0, 0);
  }
}

// --- palette -----------------------------------------------------------

function setColor(i: number, isBg: boolean) {
  if (isBg) {
    selBg = i;
  } else {
    selFg = i;
  }
  refreshSwatches();
  redrawCharSwatch();
}

function refreshSwatches() {
  if (!doc) {
    return;
  }
  swatches.forEach((b, n) => {
    b.classList.toggle("fg", n === selFg);
    b.classList.toggle("bg", n === selBg);
  });
  fgPreview.getContext("2d")!.fillStyle = convert_ega_to_style(doc.palette[selFg]);
  fgPreview.getContext("2d")!.fillRect(0, 0, fgPreview.width, fgPreview.height);
  bgPreview.getContext("2d")!.fillStyle = convert_ega_to_style(doc.palette[selBg]);
  bgPreview.getContext("2d")!.fillRect(0, 0, bgPreview.width, bgPreview.height);
}

// --- tool selection ----------------------------------------------------

function selectTool(t: Tool) {
  tool = t;
  toolButtons.forEach((b, k) => b.classList.toggle("sel", k === t));
  if (pickerPopup) {
    toggleCharPicker();
  }
  // Leaving the select tool drops any marquee / pending paste.
  if (t !== "select") {
    selection = null;
    selecting = false;
    pasteMode = false;
  }
  refreshTopPanel();
  if (overlay) {
    overlay.style.cursor = t === "sample" ? "copy" : t === "select" ? "cell" : "crosshair";
  }
  renderOverlay();
}

// --- pointer / drawing -------------------------------------------------

function attachPointer(target: HTMLCanvasElement) {
  target.addEventListener("mousedown", onDown);
  target.addEventListener("mousemove", onMove);
  target.addEventListener("mouseup", onUp);
  target.addEventListener("mouseleave", onUp);
  target.addEventListener("contextmenu", (e) => e.preventDefault());
}

function pointerCell(e: MouseEvent): PointerCell | null {
  if (!doc || !font || !overlay) {
    return null;
  }
  const { x, y } = canvasCoords(overlay, e);
  const cellX = Math.floor(x / font.width);
  const cellY = Math.floor(y / font.height);
  const halfY = Math.floor(y / (font.height / 2));
  if (cellX < 0 || cellX >= doc.columns || cellY < 0 || cellY >= doc.rows) {
    return null;
  }
  return { cellX, cellY, halfY };
}

function onDown(e: MouseEvent) {
  if (!doc || (e.button !== 0 && e.button !== 2)) {
    return;
  }
  const pt = pointerCell(e);
  if (!pt) {
    return;
  }
  actionButton = e.button;
  cursor.x = pt.cellX;
  cursor.y = pt.cellY;
  switch (tool) {
    case "sample":
      doSample(pt);
      return;
    case "select":
      if (pasteMode) {
        stampPaste(pt);
      } else {
        selecting = true;
        selection = { x0: pt.cellX, y0: pt.cellY, x1: pt.cellX, y1: pt.cellY };
        refreshTopPanel();
        renderOverlay();
      }
      return;
    case "fill":
      startRecording();
      doFill(pt);
      commit();
      return;
    case "brush":
      startRecording();
      lastPoint = pt;
      paintBrush(pt, pt);
      break;
    case "line":
    case "rectangle":
    case "ellipse":
      dragStart = pt;
      dragCur = pt;
      renderOverlay();
      break;
  }
}

function onMove(e: MouseEvent) {
  if (!doc) {
    return;
  }
  const pt = pointerCell(e);
  if (!pt) {
    return;
  }
  hoverCell = pt;
  if (tool === "brush" && recordMap && lastPoint) {
    paintBrush(lastPoint, pt);
    lastPoint = pt;
  } else if (selecting && tool === "select") {
    selection = { x0: selection!.x0, y0: selection!.y0, x1: pt.cellX, y1: pt.cellY };
    renderOverlay();
  } else if (pasteMode && tool === "select") {
    renderOverlay(); // move the paste preview with the cursor
  } else if (dragStart && (tool === "line" || tool === "rectangle" || tool === "ellipse")) {
    dragCur = pt;
    renderOverlay();
  }
}

function onUp(e: MouseEvent) {
  if (tool === "brush" && recordMap) {
    commit();
    lastPoint = null;
  } else if (selecting && tool === "select") {
    const end = pointerCell(e);
    if (end) {
      selection = { x0: selection!.x0, y0: selection!.y0, x1: end.cellX, y1: end.cellY };
    }
    selecting = false;
    refreshTopPanel();
    renderOverlay();
  } else if (dragStart && (tool === "line" || tool === "rectangle" || tool === "ellipse")) {
    const end = pointerCell(e) ?? dragCur ?? dragStart;
    startRecording();
    applyShape(dragStart, end);
    commit();
    dragStart = dragCur = null;
    renderOverlay();
  }
}

const at: At = (x, y) => {
  if (!doc || x < 0 || x >= doc.columns || y < 0 || y >= doc.rows) {
    return undefined;
  }
  return doc.data[y * doc.columns + x];
};

function writeCell(x: number, y: number, code: number, fg: number, bg: number) {
  if (!doc || x < 0 || x >= doc.columns || y < 0 || y >= doc.rows) {
    return;
  }
  const i = y * doc.columns + x;
  const before = doc.data[i];
  if (before.code === code && before.fg === fg && before.bg === bg && !before.fg_rgb && !before.bg_rgb) {
    return;
  }
  const after: Block = { code, fg, bg };
  doc.data[i] = after;
  drawCell(i);
  if (recordMap) {
    const existing = recordMap.get(i);
    if (existing) {
      existing.after = after;
    } else {
      recordMap.set(i, { i, before, after });
    }
  }
}

// All tool edits flow through `change`; when mirror mode is on, each write is
// also applied to the horizontally-opposing cell with flip_code_x (matching
// Moebius). The mirrored write goes straight to writeCell so it isn't mirrored
// again.
const change: Change = (x, y, code, fg, bg) => {
  writeCell(x, y, code, fg, bg);
  if (mirror && doc) {
    const ox = doc.columns - 1 - x;
    if (ox !== x) {
      writeCell(ox, y, flip_code_x(code), fg, bg);
    }
  }
};

/** Brush stroke between two pointer samples, honouring the current mode + size. */
function paintBrush(from: PointerCell, to: PointerCell) {
  const col = actionButton === 2 ? selBg : selFg;
  const lo = -Math.floor(brushSize / 2);
  const hi = lo + brushSize;
  if (mode === "halfBlock") {
    for (const c of lineCoords(from.cellX, from.halfY, to.cellX, to.halfY)) {
      for (let bx = lo; bx < hi; bx++) {
        for (let by = lo; by < hi; by++) {
          setHalfBlock(at, change, doc!.columns, doc!.rows, c.x + bx, c.y + by, col);
        }
      }
    }
    return;
  }
  for (const c of lineCoords(from.cellX, from.cellY, to.cellX, to.cellY)) {
    for (let bx = lo; bx < hi; bx++) {
      for (let by = lo; by < hi; by++) {
        applyCharMode(c.x + bx, c.y + by);
      }
    }
  }
}

function applyCharMode(x: number, y: number) {
  const reduce = actionButton === 2;
  switch (mode) {
    case "char":
      change(x, y, selCode, selFg, selBg);
      break;
    case "shading":
      shadingBlock(x, y, selFg, selBg, reduce);
      break;
    case "replace":
      replaceColor(x, y, selFg, selBg);
      break;
    case "blink":
      blinkBlock(x, y, reduce);
      break;
    case "colorize":
      colorize(x, y, colorizeFg ? selFg : undefined, colorizeBg ? selBg : undefined);
      break;
    default:
      change(x, y, selCode, selFg, selBg);
  }
}

function applyShape(start: PointerCell, end: PointerCell) {
  const half = mode === "halfBlock";
  const sy = half ? start.halfY : start.cellY;
  const ey = half ? end.halfY : end.cellY;
  const coords = shapeCoords(start.cellX, sy, end.cellX, ey);
  if (half) {
    const col = actionButton === 2 ? selBg : selFg;
    for (const c of coords) {
      setHalfBlock(at, change, doc!.columns, doc!.rows, c.x, c.y, col);
    }
  } else {
    for (const c of coords) {
      change(c.x, c.y, selCode, selFg, selBg);
    }
  }
}

function shapeCoords(x0: number, y0: number, x1: number, y1: number): Pt[] {
  if (tool === "line") {
    return lineCoords(x0, y0, x1, y1);
  }
  if (tool === "rectangle") {
    return shapeFill === "filled" ? rectFilledCoords(x0, y0, x1, y1) : rectOutlineCoords(x0, y0, x1, y1);
  }
  return shapeFill === "filled"
    ? ellipseFilledCoords(x0, y0, x1, y1)
    : ellipseOutlineCoords(x0, y0, x1, y1);
}

// --- brush mode helpers (ported from Moebius brushes.js) ---------------

function shadingBlock(x: number, y: number, fg: number, bg: number, reduce: boolean) {
  const b = at(x, y);
  if (!b) {
    return;
  }
  if (reduce) {
    switch (b.code) {
      case 176: change(x, y, 32, fg, bg); break;
      case 177: change(x, y, 176, fg, bg); break;
      case 178: change(x, y, 177, fg, bg); break;
      case 219: if (b.fg === fg) change(x, y, 178, fg, bg); break;
    }
  } else {
    switch (b.code) {
      case 219: if (b.fg !== fg) change(x, y, 176, fg, bg); break;
      case 178: change(x, y, 219, fg, bg); break;
      case 177: change(x, y, 178, fg, bg); break;
      case 176: change(x, y, 177, fg, bg); break;
      default: change(x, y, 176, fg, bg);
    }
  }
}

function replaceColor(x: number, y: number, to: number, from: number) {
  const b = at(x, y);
  if (b && (b.fg === from || b.bg === from)) {
    change(x, y, b.code, b.fg === from ? to : b.fg, b.bg === from ? to : b.bg);
  }
}

function blinkBlock(x: number, y: number, unblink: boolean) {
  const b = at(x, y);
  if (
    b &&
    ((!unblink && b.bg < 8) || (unblink && b.bg >= 8)) &&
    b.code !== 0 &&
    b.code !== 32 &&
    b.code !== 255
  ) {
    change(x, y, b.code, b.fg, unblink ? b.bg - 8 : b.bg + 8);
  }
}

function colorize(x: number, y: number, fg: number | undefined, bg: number | undefined) {
  const b = at(x, y);
  if (b) {
    change(x, y, b.code, fg !== undefined ? fg : b.fg, bg !== undefined ? bg : b.bg);
  }
}

function doFill(pt: PointerCell) {
  if (!doc) {
    return;
  }
  const start = pt.cellY * doc.columns + pt.cellX;
  const b: Block = { code: selCode, fg: selFg, bg: selBg };
  if (cellsMatch(doc.data[start], b)) {
    return;
  }
  for (const i of floodFill(doc, start, (k) => doc!.data[k])) {
    change(i % doc.columns, Math.floor(i / doc.columns), selCode, selFg, selBg);
  }
}

function doSample(pt: PointerCell) {
  if (!doc) {
    return;
  }
  const b = doc.data[pt.cellY * doc.columns + pt.cellX];
  selFg = b.fg;
  selBg = b.bg;
  selCode = b.code;
  refreshSwatches();
  redrawCharSwatch();
}

// --- selection + clipboard --------------------------------------------

/** Normalised selection (top-left to bottom-right), clamped to the doc. */
function normSelection(): Rect | null {
  if (!doc || !selection) {
    return null;
  }
  return {
    x0: Math.max(0, Math.min(selection.x0, selection.x1)),
    y0: Math.max(0, Math.min(selection.y0, selection.y1)),
    x1: Math.min(doc.columns - 1, Math.max(selection.x0, selection.x1)),
    y1: Math.min(doc.rows - 1, Math.max(selection.y0, selection.y1)),
  };
}

function getBlocks(r: Rect): Blocks {
  return extractBlocks(doc!.data, doc!.columns, doc!.rows, r.x0, r.y0, r.x1, r.y1);
}

function copySelection() {
  const r = normSelection();
  if (!r) {
    return;
  }
  clipboard = getBlocks(r);
  refreshTopPanel();
  // Best-effort: also put the text on the system clipboard.
  try {
    const lines: string[] = [];
    for (let y = 0, i = 0; y < clipboard.rows; y++) {
      let line = "";
      for (let x = 0; x < clipboard.columns; x++, i++) {
        line += String.fromCharCode(clipboard.data[i].code || 32);
      }
      lines.push(line);
    }
    void navigator.clipboard?.writeText(lines.join("\n"));
  } catch {
    /* clipboard not available; internal buffer still works */
  }
}

function clearRegion(r: Rect) {
  for (let y = r.y0; y <= r.y1; y++) {
    for (let x = r.x0; x <= r.x1; x++) {
      change(x, y, 32, 7, 0);
    }
  }
}

function cutSelection() {
  const r = normSelection();
  if (!r) {
    return;
  }
  copySelection();
  startRecording();
  clearRegion(r);
  commit();
}

function deleteSelection() {
  const r = normSelection();
  if (!r) {
    return;
  }
  startRecording();
  clearRegion(r);
  commit();
}

function startPaste() {
  if (!clipboard) {
    return;
  }
  pasteMode = true;
  refreshTopPanel();
  renderOverlay();
}

function stampPaste(pt: PointerCell) {
  if (!clipboard) {
    return;
  }
  startRecording();
  for (let by = 0, i = 0; by < clipboard.rows; by++) {
    for (let bx = 0; bx < clipboard.columns; bx++, i++) {
      const b = clipboard.data[i];
      change(pt.cellX + bx, pt.cellY + by, b.code, b.fg, b.bg);
    }
  }
  commit();
  pasteMode = false;
  refreshTopPanel();
  renderOverlay();
}

function selectAll() {
  if (!doc) {
    return;
  }
  selection = { x0: 0, y0: 0, x1: doc.columns - 1, y1: doc.rows - 1 };
  refreshTopPanel();
  renderOverlay();
}

function clearSelection() {
  selection = null;
  pasteMode = false;
  refreshTopPanel();
  renderOverlay();
}

// --- per-cell render (mirrors render()'s ice-colour handling) ----------

function drawCell(i: number) {
  if (!doc || !font || !ctx) {
    return;
  }
  const block = doc.data[i];
  const x = (i % doc.columns) * font.width;
  const y = Math.floor(i / doc.columns) * font.height;
  if (doc.c64_background === undefined && block.bg >= 8 && !doc.ice_colors) {
    font.draw(
      ctx,
      { fg: block.fg, bg: block.bg - 8, code: block.code, fg_rgb: block.fg_rgb, bg_rgb: block.bg_rgb },
      x,
      y,
      doc.c64_background
    );
  } else {
    font.draw(ctx, block, x, y, doc.c64_background);
  }
}

// --- undo/redo ---------------------------------------------------------

function startRecording() {
  recordMap = new Map();
}

function commit() {
  if (!recordMap) {
    return;
  }
  const changes = [...recordMap.values()].filter(
    (c) => c.before.code !== c.after.code || c.before.fg !== c.after.fg || c.before.bg !== c.after.bg
  );
  recordMap = null;
  if (changes.length === 0) {
    return;
  }
  undoStack.push({ kind: "cells", changes });
  redoStack.length = 0;
  post({ type: "edit" });
  updatePreviewFull();
}

async function undo() {
  const entry = undoStack.pop();
  if (!entry || !doc) {
    return;
  }
  if (entry.kind === "cells") {
    for (const c of entry.changes) {
      doc.data[c.i] = c.before;
      drawCell(c.i);
    }
    updatePreviewFull();
  } else if (entry.kind === "setting") {
    doc[entry.key] = entry.before;
    await rerender();
  } else {
    applySnapshot(entry.before);
    await rerender();
  }
  redoStack.push(entry);
}

async function redo() {
  const entry = redoStack.pop();
  if (!entry || !doc) {
    return;
  }
  if (entry.kind === "cells") {
    for (const c of entry.changes) {
      doc.data[c.i] = c.after;
      drawCell(c.i);
    }
    updatePreviewFull();
  } else if (entry.kind === "setting") {
    doc[entry.key] = entry.after;
    await rerender();
  } else {
    applySnapshot(entry.after);
    await rerender();
  }
  undoStack.push(entry);
}

// --- typing ------------------------------------------------------------

window.addEventListener("keydown", (e) => {
  if (!doc) {
    return;
  }
  // Don't hijack keys while a dialog input is focused.
  if (e.target instanceof HTMLInputElement) {
    return;
  }
  const ctrl = e.ctrlKey || e.metaKey;

  // Selection tool: clipboard shortcuts + delete/deselect, no typing.
  if (tool === "select") {
    if (ctrl) {
      switch (e.key.toLowerCase()) {
        case "c": copySelection(); e.preventDefault(); return;
        case "x": cutSelection(); e.preventDefault(); return;
        case "v": startPaste(); e.preventDefault(); return;
        case "a": selectAll(); e.preventDefault(); return;
        default: return; // leave Ctrl+Z/Y to VS Code
      }
    }
    switch (e.key) {
      case "Escape": clearSelection(); e.preventDefault(); return;
      case "Delete":
      case "Backspace": deleteSelection(); e.preventDefault(); return;
      default: return;
    }
  }

  if (ctrl || e.altKey) {
    return; // leave Ctrl+Z etc. to VS Code
  }
  switch (e.key) {
    case "ArrowLeft": cursor.x = Math.max(0, cursor.x - 1); break;
    case "ArrowRight": cursor.x = Math.min(doc.columns - 1, cursor.x + 1); break;
    case "ArrowUp": cursor.y = Math.max(0, cursor.y - 1); break;
    case "ArrowDown": cursor.y = Math.min(doc.rows - 1, cursor.y + 1); break;
    case "Enter": cursor.x = 0; cursor.y = Math.min(doc.rows - 1, cursor.y + 1); break;
    case "Backspace":
      if (cursor.x > 0) cursor.x--;
      else if (cursor.y > 0) { cursor.y--; cursor.x = doc.columns - 1; }
      typeStamp(32);
      e.preventDefault();
      return;
    default:
      if (e.key.length === 1) {
        typeStamp(unicode_to_cp437(e.key.codePointAt(0)!));
        advanceCursor();
        e.preventDefault();
        return;
      }
      return;
  }
  renderOverlay();
  e.preventDefault();
});

function typeStamp(code: number) {
  if (!doc) {
    return;
  }
  startRecording();
  change(cursor.x, cursor.y, code, selFg, selBg);
  commit();
  renderOverlay();
}

function advanceCursor() {
  if (!doc) {
    return;
  }
  cursor.x++;
  if (cursor.x >= doc.columns) {
    cursor.x = 0;
    cursor.y = Math.min(doc.rows - 1, cursor.y + 1);
  }
}

// --- overlay (shape preview + text cursor) -----------------------------

function clearOverlay() {
  if (overlay && overlayCtx) {
    overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  }
}

function renderOverlay() {
  if (!doc || !font || !overlayCtx) {
    return;
  }
  clearOverlay();
  refreshStatus();
  if (dragStart && dragCur && (tool === "line" || tool === "rectangle" || tool === "ellipse")) {
    drawShapePreview(dragStart, dragCur);
    return;
  }
  if (tool === "select") {
    drawSelectionOverlay();
    return;
  }
  if (cursorOn) {
    const x = cursor.x * font.width;
    const y = cursor.y * font.height;
    overlayCtx.strokeStyle = "rgba(255,255,255,0.9)";
    overlayCtx.strokeRect(x + 0.5, y + 0.5, font.width - 1, font.height - 1);
    overlayCtx.fillStyle = "rgba(255,255,255,0.8)";
    overlayCtx.fillRect(x, y + font.height - 2, font.width, 2);
  }
}

function drawSelectionOverlay() {
  if (!doc || !font || !overlayCtx) {
    return;
  }
  const fw = font.width;
  const fh = font.height;
  // pending paste: preview the clipboard under the cursor
  if (pasteMode && clipboard && hoverCell) {
    overlayCtx.globalAlpha = 0.7;
    for (let by = 0, i = 0; by < clipboard.rows; by++) {
      for (let bx = 0; bx < clipboard.columns; bx++, i++) {
        font.draw(
          overlayCtx,
          clipboard.data[i],
          (hoverCell.cellX + bx) * fw,
          (hoverCell.cellY + by) * fh
        );
      }
    }
    overlayCtx.globalAlpha = 1;
    return;
  }
  const r = normSelection();
  if (!r) {
    return;
  }
  const x = r.x0 * fw;
  const y = r.y0 * fh;
  const w = (r.x1 - r.x0 + 1) * fw;
  const h = (r.y1 - r.y0 + 1) * fh;
  overlayCtx.fillStyle = "rgba(120,170,255,0.18)";
  overlayCtx.fillRect(x, y, w, h);
  overlayCtx.strokeStyle = "rgba(255,255,255,0.95)";
  overlayCtx.setLineDash([4, 3]);
  overlayCtx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  overlayCtx.setLineDash([]);
}

function drawShapePreview(start: PointerCell, end: PointerCell) {
  if (!doc || !font || !overlayCtx) {
    return;
  }
  const half = mode === "halfBlock";
  const sy = half ? start.halfY : start.cellY;
  const ey = half ? end.halfY : end.cellY;
  const coords = shapeCoords(start.cellX, sy, end.cellX, ey);
  if (half) {
    const col = actionButton === 2 ? selBg : selFg;
    overlayCtx.fillStyle = convert_ega_to_style(doc.palette[col]);
    const hh = font.height / 2;
    for (const c of coords) {
      overlayCtx.fillRect(c.x * font.width, c.y * hh, font.width, hh);
    }
  } else {
    for (const c of coords) {
      font.draw(overlayCtx, { code: selCode, fg: selFg, bg: selBg }, c.x * font.width, c.y * font.height);
    }
  }
}

setInterval(() => {
  if (doc && !(dragStart && dragCur)) {
    cursorOn = !cursorOn;
    renderOverlay();
  }
}, 500);

// --- preview pane ------------------------------------------------------

function updatePreviewFull() {
  if (!previewFull || !artCanvas) {
    return;
  }
  const maxW = 220;
  const scale = Math.min(1, maxW / artCanvas.width);
  previewFull.width = Math.max(1, Math.round(artCanvas.width * scale));
  previewFull.height = Math.max(1, Math.round(artCanvas.height * scale));
  const pctx = previewFull.getContext("2d")!;
  pctx.imageSmoothingEnabled = true;
  pctx.clearRect(0, 0, previewFull.width, previewFull.height);
  pctx.drawImage(artCanvas, 0, 0, artCanvas.width, artCanvas.height, 0, 0, previewFull.width, previewFull.height);
}

// --- status bar --------------------------------------------------------

function refreshStatus() {
  if (!statusBar || !doc) {
    return;
  }
  statusBar.innerHTML = "";
  const ls = clickableStatus(`Letter Spacing ${doc.use_9px_font ? "On" : "Off"}`, () =>
    toggleSetting("use_9px_font")
  );
  const ice = clickableStatus(`iCE Colors ${doc.ice_colors ? "On" : "Off"}`, () =>
    toggleSetting("ice_colors")
  );
  const mir = clickableStatus(`Mirror ${mirror ? "On" : "Off"}`, () => {
    mirror = !mirror;
    refreshStatus();
  });
  mir.title = "Mirror drawing horizontally across the canvas centre";
  const left = el("div", "m-status-left");
  left.append(ls, ice, mir);
  const mid = span("m-status-toggle m-status-mid", `${doc.columns} × ${doc.rows}`);
  mid.title = "Click to resize the canvas";
  mid.addEventListener("click", openResizeDialog);
  const name = clickableStatus(fileName, () => post({ type: "saveAs" }));
  name.title = "Export as… (choose location and format: .ans / .bin / .xb)";
  const sauce = clickableStatus(`SAUCE ${writeSauce ? "On" : "Off"}`, () => {
    writeSauce = !writeSauce;
    refreshStatus();
  });
  sauce.title =
    "Write SAUCE metadata on save (.bin/.xb need it to reload at the right size)";
  const right = el("div", "m-status-right");
  if (isCtrlA) {
    const tag = span("", "Ctrl-A");
    tag.title = "Synchronet Ctrl-A encoded; saves back as Ctrl-A";
    right.append(tag);
  }
  right.append(
    name,
    sauce,
    span("", doc.font_name || "IBM VGA"),
    span("", `Ln ${cursor.y}, Col ${cursor.x}`),
    span("m-version", `v${__MOEBIUS_VERSION__}`)
  );
  statusBar.append(left, mid, right);
}

function toggleSetting(key: "ice_colors" | "use_9px_font") {
  if (!doc) {
    return;
  }
  const before = doc[key];
  doc[key] = !before;
  undoStack.push({ kind: "setting", key, before, after: doc[key] });
  redoStack.length = 0;
  post({ type: "edit" });
  void rerender();
}

let resizeDialog: HTMLElement | null = null;

function openResizeDialog() {
  if (!doc || resizeDialog) {
    return;
  }
  resizeDialog = el("div", "m-dialog");
  const colInput = numberInput(doc.columns);
  const rowInput = numberInput(doc.rows);
  const apply = () => {
    const c = parseInt(colInput.value, 10);
    const r = parseInt(rowInput.value, 10);
    if (Number.isInteger(c) && Number.isInteger(r) && c > 0 && r > 0 && c <= 4000 && r <= 10000) {
      resizeCanvas(c, r);
      closeResizeDialog();
    }
  };
  resizeDialog.append(
    span("m-tool-label", "Resize canvas"),
    field("Columns", colInput),
    field("Rows", rowInput)
  );
  const actions = el("div", "m-dialog-actions");
  actions.append(
    actionButtonEl("Apply", false, apply),
    actionButtonEl("Cancel", false, closeResizeDialog)
  );
  resizeDialog.appendChild(actions);
  resizeDialog.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      apply();
    } else if (e.key === "Escape") {
      closeResizeDialog();
    }
    e.stopPropagation();
  });
  root.appendChild(resizeDialog);
  colInput.focus();
  colInput.select();
}

function closeResizeDialog() {
  if (resizeDialog) {
    resizeDialog.remove();
    resizeDialog = null;
  }
}

function numberInput(value: number): HTMLInputElement {
  const i = document.createElement("input");
  i.type = "number";
  i.className = "m-num-input";
  i.value = String(value);
  i.min = "1";
  return i;
}
function field(name: string, input: HTMLInputElement): HTMLElement {
  const f = el("label", "m-field");
  f.append(span("", name), input);
  return f;
}

function resizeCanvas(columns: number, rows: number) {
  if (!doc || (columns === doc.columns && rows === doc.rows)) {
    return;
  }
  const before: DocSnapshot = { columns: doc.columns, rows: doc.rows, data: doc.data.slice() };
  resize_canvas(doc, columns, rows);
  const after: DocSnapshot = { columns: doc.columns, rows: doc.rows, data: doc.data.slice() };
  undoStack.push({ kind: "resize", before, after });
  redoStack.length = 0;
  clampCursorAndSelection();
  post({ type: "edit" });
  void rerender();
}

function applySnapshot(s: DocSnapshot) {
  if (!doc) {
    return;
  }
  doc.columns = s.columns;
  doc.rows = s.rows;
  doc.data = s.data.slice(); // copy so later edits don't mutate the snapshot
  clampCursorAndSelection();
}

function clampCursorAndSelection() {
  if (!doc) {
    return;
  }
  cursor.x = Math.min(cursor.x, doc.columns - 1);
  cursor.y = Math.min(cursor.y, doc.rows - 1);
  selection = null;
  pasteMode = false;
}

// --- save --------------------------------------------------------------

function serialize(format?: string): Uint8Array {
  if (!doc) {
    return currentBytes;
  }
  const ownExt = (ext || ".ans").toLowerCase();
  const fmt = (format || ownExt).toLowerCase();

  // Synchronet Ctrl-A: encode as ANSI (no SAUCE), then translate to Ctrl-A.
  if (fmt === ".asc" || fmt === ".msg") {
    const ansiOut = encode_as_ansi(doc, true, {});
    const ansiBytes =
      ansiOut instanceof Uint8Array
        ? ansiOut
        : new Uint8Array(ansiOut.buffer, ansiOut.byteOffset, ansiOut.byteLength);
    const ctrla = ansiToCtrla(ansiBytes);
    if (fmt === ownExt) {
      currentBytes = ctrla;
    }
    return ctrla;
  }

  // Write SAUCE unless the user turned it off. .bin/.xb store their dimensions
  // ONLY in SAUCE, so without it they reload at the wrong width.
  const noSauce = !writeSauce;
  let out: Uint8Array | Int8Array;
  switch (fmt) {
    case ".bin":
      out = encode_as_bin(doc, noSauce);
      break;
    case ".xb":
      out = encode_as_xbin(doc, noSauce);
      break;
    default:
      out = encode_as_ansi(doc, noSauce, {});
  }
  const bytes =
    out instanceof Uint8Array ? out : new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  // Only cache as the document's current bytes when serializing its own format.
  if (fmt === ownExt) {
    currentBytes = bytes;
  }
  return bytes;
}

// --- fallbacks ---------------------------------------------------------

function showSummary(msg: InitMsg, detail?: string) {
  root.className = "";
  const hex = [...currentBytes.slice(0, 64)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  root.innerHTML = `
    <div class="m-panel">
      <h1>Moebius ANSI Editor</h1>
      <p class="m-status">Could not render &mdash; showing raw bytes (read-only).</p>
      <dl>
        <dt>File</dt><dd>${escapeHtml(msg.fileName)}</dd>
        <dt>Type</dt><dd>${escapeHtml(msg.ext || "(none)")}</dd>
        <dt>Size</dt><dd>${currentBytes.length.toLocaleString()} bytes</dd>
      </dl>
      ${detail ? `<p class="m-label">Reason:</p><pre class="m-hex">${escapeHtml(detail)}</pre>` : ""}
      <p class="m-label">First 64 bytes:</p>
      <pre class="m-hex">${hex || "(empty)"}</pre>
    </div>`;
}

function showError(text: string) {
  if (!root) {
    return;
  }
  root.className = "";
  root.innerHTML = `
    <div class="m-panel">
      <h1>Moebius ANSI Editor</h1>
      <p class="m-status" style="color: var(--vscode-errorForeground);">Error</p>
      <pre class="m-hex">${escapeHtml(text)}</pre>
    </div>`;
}

// --- helpers -----------------------------------------------------------

function el(tag: string, className: string): HTMLElement {
  const e = document.createElement(tag);
  e.className = className;
  return e;
}
function span(className: string, text: string): HTMLElement {
  const s = document.createElement("span");
  if (className) {
    s.className = className;
  }
  s.textContent = text;
  return s;
}
function label(text: string): HTMLElement {
  return span("m-tool-label", text);
}
function clickableStatus(text: string, onClick: () => void): HTMLElement {
  const s = span("m-status-toggle", text);
  s.addEventListener("click", onClick);
  return s;
}

function canvasCoords(canvas: HTMLCanvasElement, e: MouseEvent): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  const sx = canvas.width / rect.width;
  const sy = canvas.height / rect.height;
  return { x: (e.clientX - rect.left) * sx, y: (e.clientY - rect.top) * sy };
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}
function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}
function escapeHtml(s: string): string {
  const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return s.replace(/[&<>"']/g, (c) => map[c]);
}

post({ type: "ready" });
post({ type: "info", text: "webview script started" });
