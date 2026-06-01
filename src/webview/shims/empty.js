// Inert stub. Aliased in place of Node/Electron modules that Moebius source
// `require()`s but that never run inside the VS Code webview (fs, electron,
// @electron/remote, discord-rpc, discord.js, ws). File I/O and IPC are handled
// by the extension host over postMessage instead.
module.exports = new Proxy(
  {},
  {
    get() {
      return undefined;
    },
  }
);
