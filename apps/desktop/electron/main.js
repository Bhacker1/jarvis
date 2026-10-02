const { app, BrowserWindow, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");

const PORT = process.env.JARVIS_PORT || "4321";
const HOST = "127.0.0.1";
const BASE = `http://${HOST}:${PORT}`;

// Locate the Bun runtime (daemon runs on Bun).
function resolveBun() {
  const candidates = [
    process.env.JARVIS_BUN,
    path.join(os.homedir(), ".bun/bin/bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return "bun"; // fall back to PATH
}

// In a packaged app the daemon ships under Resources; in dev it's in the workspace.
function resolveDaemonEntry() {
  const packaged = path.join(process.resourcesPath || "", "daemon", "src", "index.ts");
  if (fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, "..", "..", "daemon", "src", "index.ts");
}

function ping() {
  return new Promise((resolve) => {
    const req = http.get(`${BASE}/health`, (res) => {
      resolve(res.statusCode === 200);
      res.resume();
    });
    req.on("error", () => resolve(false));
    req.setTimeout(800, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForHealth(retries = 80) {
  for (let i = 0; i < retries; i++) {
    if (await ping()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

let daemon = null;

// Start the daemon unless one is already listening (then we just attach).
async function ensureDaemon() {
  if (await ping()) return;
  const bun = resolveBun();
  const entry = resolveDaemonEntry();
  const logDir = path.join(os.homedir(), ".jarvis2", "logs");
  try {
    fs.mkdirSync(logDir, { recursive: true });
  } catch {
    /* ignore */
  }
  const out = fs.openSync(path.join(logDir, "daemon.log"), "a");
  daemon = spawn(bun, ["run", entry], {
    env: { ...process.env, JARVIS_PORT: String(PORT), JARVIS_HOST: HOST },
    stdio: ["ignore", out, out],
  });
  daemon.on("exit", () => {
    daemon = null;
  });
}

let win = null;

async function createWindow() {
  await ensureDaemon();
  const healthy = await waitForHealth();

  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) =>
    cb(permission === "media" || permission === "microphone" || permission === "notifications"),
  );

  win = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 480,
    minHeight: 600,
    backgroundColor: "#0b0f17",
    titleBarStyle: "hiddenInset",
    title: "JARVIS",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "allow" };
  });
  win.on("closed", () => {
    win = null;
  });

  if (healthy) {
    await win.loadURL(BASE + "/");
  } else {
    await win.loadURL(
      "data:text/html," +
        encodeURIComponent(
          `<body style="background:#0b0f17;color:#e5e7eb;font:16px system-ui;padding:3rem">
           <h2>JARVIS daemon didn't start</h2>
           <p>Check <code>~/.jarvis2/logs/daemon.log</code>. Ensure <code>bun</code> is installed and you ran <code>pnpm install</code>.</p>
           </body>`,
        ),
    );
  }
}

app.whenReady().then(createWindow).catch((e) => {
  console.error(e);
  app.quit();
});
app.on("activate", () => {
  if (!win) createWindow();
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// Gracefully stop the daemon before the app exits: hold quit, SIGTERM, wait for
// the daemon to exit (or force-kill after a timeout), then actually quit.
// The daemon bounds its own shutdown at 8 s (apps/daemon/src/index.ts
// SHUTDOWN_DEADLINE_MS); this must stay above that so the graceful path
// (pulse/protocol drain, channel + MCP stops, sqlite.close) can finish.
const DAEMON_KILL_TIMEOUT_MS = 10000;
let quitting = false;
app.on("before-quit", (e) => {
  if (quitting || !daemon) return;
  e.preventDefault();
  quitting = true;
  const d = daemon;
  daemon = null;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    app.quit();
  };
  d.once("exit", finish);
  try {
    d.kill("SIGTERM");
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    try {
      d.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    finish();
  }, DAEMON_KILL_TIMEOUT_MS);
});

// Last-resort cleanup if the process is torn down without before-quit.
process.on("exit", () => {
  if (daemon) {
    try {
      daemon.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
});
