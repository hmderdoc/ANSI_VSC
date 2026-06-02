import * as vscode from "vscode";
import {
  ANSI_EDITOR_VIEW_TYPE,
  BIN_EDITOR_VIEW_TYPE,
  HostToWebview,
  WebviewToHost,
} from "./protocol";

/** Backing document for a Moebius-edited file. */
class MoebiusDocument implements vscode.CustomDocument {
  /** The live webview panel editing this document (one per document). */
  panel?: vscode.WebviewPanel;
  private reqCounter = 0;
  private readonly pending = new Map<number, (bytes: Uint8Array) => void>();

  constructor(
    public readonly uri: vscode.Uri,
    public readonly ext: string,
    public initialBytes: Uint8Array,
    public columns: number | undefined
  ) {}

  /**
   * Ask the webview for the current serialized bytes (for save / backup /
   * export). `format` (a file extension like ".bin") selects the encoder; when
   * omitted the document's own format is used.
   */
  requestBytes(format?: string): Promise<Uint8Array> {
    const panel = this.panel;
    if (!panel) {
      // No live editor (e.g. backup of a never-resolved doc): fall back to original.
      return Promise.resolve(this.initialBytes);
    }
    const requestId = ++this.reqCounter;
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Timed out waiting for bytes from the editor."));
      }, 10_000);
      this.pending.set(requestId, (bytes) => {
        clearTimeout(timer);
        resolve(bytes);
      });
      post(panel, { type: "getBytes", requestId, format });
    });
  }

  resolveBytes(requestId: number, bytes: Uint8Array) {
    const cb = this.pending.get(requestId);
    if (cb) {
      this.pending.delete(requestId);
      cb(bytes);
    }
  }

  dispose() {
    this.pending.clear();
  }
}

function post(panel: vscode.WebviewPanel, message: HostToWebview) {
  void panel.webview.postMessage(message);
}

export class MoebiusEditorProvider
  implements vscode.CustomEditorProvider<MoebiusDocument>
{
  static readonly viewType = ANSI_EDITOR_VIEW_TYPE;

  static register(context: vscode.ExtensionContext): vscode.Disposable {
    const provider = new MoebiusEditorProvider(context);
    const opts = {
      supportsMultipleEditorsPerDocument: false,
      webviewOptions: { retainContextWhenHidden: true },
    };
    return vscode.Disposable.from(
      vscode.window.registerCustomEditorProvider(
        ANSI_EDITOR_VIEW_TYPE,
        provider,
        opts
      ),
      vscode.window.registerCustomEditorProvider(
        BIN_EDITOR_VIEW_TYPE,
        provider,
        opts
      )
    );
  }

  private readonly _onDidChange = new vscode.EventEmitter<
    vscode.CustomDocumentEditEvent<MoebiusDocument>
  >();
  readonly onDidChangeCustomDocument = this._onDidChange.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  async openCustomDocument(
    uri: vscode.Uri,
    openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken
  ): Promise<MoebiusDocument> {
    const source = openContext.backupId
      ? vscode.Uri.parse(openContext.backupId)
      : uri;
    const bytes =
      uri.scheme === "untitled"
        ? new Uint8Array()
        : await vscode.workspace.fs.readFile(source);

    const ext = extname(uri).toLowerCase();
    // No width prompt: .bin dimensions come from SAUCE when present; otherwise
    // the webview opens at a default width that can be corrected via resize.
    return new MoebiusDocument(uri, ext, bytes, undefined);
  }

  async resolveCustomEditor(
    document: MoebiusDocument,
    panel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    document.panel = panel;
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, "dist"),
        vscode.Uri.joinPath(this.context.extensionUri, "media"),
      ],
    };
    panel.webview.html = this.getHtml(panel.webview);

    const sub = panel.webview.onDidReceiveMessage((msg: WebviewToHost) => {
      switch (msg.type) {
        case "ready":
          post(panel, {
            type: "init",
            uri: document.uri.toString(),
            fileName: basename(document.uri),
            ext: document.ext,
            bytesB64: toBase64(document.initialBytes),
            columns: document.columns,
          });
          break;
        case "edit":
          // The webview owns the canvas state and its own undo/redo stacks.
          // We register each stroke with VS Code so Ctrl+Z/Ctrl+Y (and the
          // dirty indicator) work; undo/redo just signal the webview to
          // reverse/replay, which it does in the same order VS Code calls them.
          this._onDidChange.fire({
            document,
            label: "Edit",
            undo: () => {
              if (document.panel) {
                post(document.panel, { type: "undo" });
              }
            },
            redo: () => {
              if (document.panel) {
                post(document.panel, { type: "redo" });
              }
            },
          });
          break;
        case "bytes":
          document.resolveBytes(msg.requestId, fromBase64(msg.bytesB64));
          break;
        case "info":
          console.log("[moebius webview]", msg.text);
          break;
        case "error":
          vscode.window.showErrorMessage(`Moebius: ${msg.text}`);
          break;
        case "saveAs":
          void this.exportAs(document);
          break;
      }
    });
    panel.onDidDispose(() => {
      sub.dispose();
      if (document.panel === panel) {
        document.panel = undefined;
      }
    });
  }

  async saveCustomDocument(
    document: MoebiusDocument,
    _token: vscode.CancellationToken
  ): Promise<void> {
    const bytes = await document.requestBytes();
    await vscode.workspace.fs.writeFile(document.uri, bytes);
    document.initialBytes = bytes;
  }

  async saveCustomDocumentAs(
    document: MoebiusDocument,
    destination: vscode.Uri,
    _token: vscode.CancellationToken
  ): Promise<void> {
    // Serialize in the destination's format (so Save As across .ans/.bin/.xb works).
    const bytes = await document.requestBytes(extname(destination).toLowerCase());
    await vscode.workspace.fs.writeFile(destination, bytes);
  }

  /** Export the current document to a chosen location + format (from the status bar). */
  private async exportAs(document: MoebiusDocument): Promise<void> {
    const base = basename(document.uri).replace(/\.[^.]+$/, "");
    const dir = vscode.Uri.joinPath(document.uri, "..");
    const destination = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(dir, `${base}.ans`),
      filters: {
        "ANSI art": ["ans", "diz", "nfo"],
        "Synchronet Ctrl-A": ["asc", "msg"],
        "Binary Text": ["bin"],
        XBin: ["xb"],
      },
      title: "Export ANSI art as…",
    });
    if (!destination) {
      return;
    }
    try {
      const bytes = await document.requestBytes(extname(destination).toLowerCase());
      await vscode.workspace.fs.writeFile(destination, bytes);
      const open = await vscode.window.showInformationMessage(
        `Exported to ${basename(destination)}`,
        "Open"
      );
      if (open === "Open") {
        const viewType =
          extname(destination).toLowerCase() === ".bin"
            ? BIN_EDITOR_VIEW_TYPE
            : ANSI_EDITOR_VIEW_TYPE;
        await vscode.commands.executeCommand("vscode.openWith", destination, viewType);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`Moebius export failed: ${String(err)}`);
    }
  }

  async revertCustomDocument(
    document: MoebiusDocument,
    _token: vscode.CancellationToken
  ): Promise<void> {
    const bytes = await vscode.workspace.fs.readFile(document.uri);
    document.initialBytes = bytes;
    if (document.panel) {
      post(document.panel, {
        type: "init",
        uri: document.uri.toString(),
        fileName: basename(document.uri),
        ext: document.ext,
        bytesB64: toBase64(bytes),
        columns: document.columns,
      });
    }
  }

  async backupCustomDocument(
    document: MoebiusDocument,
    context: vscode.CustomDocumentBackupContext,
    _token: vscode.CancellationToken
  ): Promise<vscode.CustomDocumentBackup> {
    const bytes = await document.requestBytes();
    await vscode.workspace.fs.writeFile(context.destination, bytes);
    return {
      id: context.destination.toString(),
      delete: async () => {
        try {
          await vscode.workspace.fs.delete(context.destination);
        } catch {
          /* already gone */
        }
      },
    };
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = makeNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "style.css")
    );
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} blob: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${webview.cspSource}`,
    ].join("; ");

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${styleUri}" rel="stylesheet">
  <title>Moebius</title>
</head>
<body>
  <div id="moebius-root">
    <div class="m-panel">
      <h1>Moebius ANSI Editor</h1>
      <p class="m-status">Webview loaded &mdash; waiting for script&hellip;</p>
      <p class="m-label">If this message stays, the bundle (webview.js) did not run.</p>
    </div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

// --- base64 (host side uses Node Buffer) ---
function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
function fromBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

// --- tiny path helpers (avoid Node 'path' in the host bundle surface) ---
function basename(uri: vscode.Uri): string {
  const p = uri.path;
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}
function extname(uri: vscode.Uri): string {
  const b = basename(uri);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(i) : "";
}
function makeNonce(): string {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 32; i++) {
    s += chars[Math.floor(Math.random() * chars.length)];
  }
  return s;
}
