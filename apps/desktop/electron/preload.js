// Minimal preload. The UI is a normal web app talking to the local daemon over
// HTTP/WS, so nothing privileged is needed yet. Kept as the seam for future
// native bridges (file pickers, global hotkeys, menubar, etc.).
const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("jarvis", {
  desktop: true,
  version: "0.1.0",
  platform: process.platform,
});
