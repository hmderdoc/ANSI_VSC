# Moebius ANSI Editor for VS Code

Edit ANSI / ASCII art (`.ans`, `.bin`, `.xb`, `.nfo`, `.diz`, and friends) inside
VS Code, powered by a fork of [Moebius](https://github.com/blocktronics/moebius).

> Status: **Phase 4 — Moebius-style editor.** The UI follows Moebius: a left
> sidebar with the current fg/bg colour pair, one shared palette (left-click sets
> fg, right-click sets bg) and the tool icons; a **contextual top panel** that
> changes with the active tool; the editing canvas in the centre; a preview pane
> on the right; and a bottom status bar (Letter Spacing / iCE Colours toggles,
> dimensions, font, cursor position).
>
> Tools: **select** (marquee + copy/cut/paste/delete), **brush**, **line**,
> **rectangle**, **ellipse**, **fill**, and **sample** (eyedropper).
> Brush/line/shape tools draw in **Half Block** (columns × rows×2 pixels — the
> staple ANSI technique) or **Character** (stamp a chosen glyph); the brush also
> offers **Shading / Replace / Blink / Colorize** and an adjustable **brush
> size**, and rectangle/ellipse offer **Outline / Filled** — all ported from
> Moebius. The **select** tool supports Ctrl+C/X/V, Delete, and Select-All, with
> a follow-the-cursor paste. You can also **type** at a text cursor. Click the
> **dimensions in the status bar** to resize the canvas (content preserved,
> new cells blank). Each action is one undo step (Ctrl+Z / Ctrl+Y); **Save**
> re-serializes via the matching Moebius encoder, preserving SAUCE presence. All
> Moebius fonts are embedded and selected by `font_name`; `.bin` opens at the
> prompted column width.
>
> Known limits: paste places a copy (no live float/move of a selection yet); the
> clipboard is internal (copy also writes plain text to the system clipboard, but
> paste reads the internal buffer); no true-colour brush (palette indices 0–15;
> true colour only round-trips in UTF-8 ANSI); 24 rarely-used codepage fonts
> (e.g. CP720) aren't in `vendor/` and fall back to CP437. Parse failures fall
> back to a read-only byte summary.

## Architecture

| Layer | Runs in | Responsibility |
| --- | --- | --- |
| `src/extension.ts` | Extension host (Node) | Activation, command registration |
| `src/moebiusEditorProvider.ts` | Extension host (Node) | `CustomEditorProvider`: read/write file bytes, save/backup/revert, webview lifecycle |
| `src/webview/main.ts` | Webview (browser) | Reuses Moebius (`vendor/moebius`) to parse, render and edit; talks to the host over `postMessage` |
| `vendor/moebius/` | — | Vendored Moebius source (Apache-2.0). `app/libtextmode` is the framework-agnostic format/render core |

File I/O lives entirely in the host (`vscode.workspace.fs`). The webview never
touches the disk: it receives bytes on open and returns serialized bytes on save.
Moebius's Electron/Node dependencies (`fs`, `electron`, `@electron/remote`, `ws`,
…) are aliased to browser shims in `esbuild.js`.

## Develop

```bash
npm install
npm run build      # or: npm run watch
```

Then press **F5** ("Run Moebius Extension") to launch an Extension Development
Host, and open any `.ans` file. For `.bin` files, right-click → **Open With
Moebius ANSI Editor**, or run the **Moebius: Open With Moebius ANSI Editor**
command.

## Supported file types

Auto-associated: `.ans .nfo .diz .asc .xb .adf .idf .tnd`
Opt-in (via command / "Reopen Editor With…"): `.bin`. Dimensions come from the
file's SAUCE record; a headerless `.bin` opens at a default width that you can
correct with the status-bar resize.

## Install (from a `.vsix`)

Download the `.vsix` from the [Releases](../../releases) page, then in VS Code:
Extensions view → ··· menu → **Install from VSIX…** → pick the file → Reload.
For a **Remote-SSH** workspace, install it on the remote host (the custom editor
runs in the remote extension host), e.g. `code --install-extension <file>.vsix`
in a terminal on the remote.

## Build a `.vsix` locally

```bash
npm install
npm run package     # builds + writes moebius-vscode-<version>.vsix
```

`npm run package` is self-contained (it doesn't need `@vscode/vsce`, whose recent
versions require Node 20). The build prefers native esbuild and falls back to
`esbuild-wasm` automatically, so it works under any Node architecture.

## Releasing (GitHub Actions)

Cutting a release is tag-driven (see `.github/workflows/release.yml`):

```bash
npm version patch        # bumps package.json and creates tag vX.Y.Z
git push --follow-tags
```

The workflow verifies the tag matches `package.json`, builds the `.vsix`, and
publishes it as a GitHub Release asset. `.github/workflows/ci.yml` also
type-checks and builds on every push/PR. The status bar shows the running
version (`vX.Y.Z`) so installs are easy to verify.

> Distribution is intentionally minimal for now (GitHub Releases for BBS
> sysops). Publishing to a marketplace later (Open VSX / VS Marketplace) would
> need a real `publisher` id and an `ovsx`/`vsce` publish step with a token.

## License

Extension code: Apache-2.0 (see `LICENSE`). Bundles a fork of Moebius
(Apache-2.0) — see `vendor/moebius/LICENSE.txt`.
