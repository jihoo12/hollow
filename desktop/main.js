// hollow desktop: an Electron window around `hollow --web`.
//
// The agent and its HTTP server run unchanged in a child process (Electron's own Node, via
// ELECTRON_RUN_AS_NODE), so the core stays dependency-free. This file only starts that server,
// reads the URL it prints, and shows it in a locked-down window.

import { app, BrowserWindow, dialog, Menu, shell } from "electron";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(HERE, "..", "src", "main.ts");
const URL_LINE = /hollow web UI: (http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+)/;

/** Arguments after `electron .` go to hollow (e.g. --profile x, --model y); a bare folder sets the cwd. */
const passthrough = process.argv.slice(app.isPackaged ? 1 : 2).filter((a) => a !== ".");
let workdir = os.homedir();
if (passthrough.length && !passthrough[0].startsWith("-")) workdir = path.resolve(passthrough.shift());

let win = null;
let backend = null; // { child, origin }
let quitting = false;

function startBackend(cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY, "--web", "--no-browser", "--port", "0", ...passthrough], {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    let found = false;
    const onData = (chunk) => {
      const text = chunk.toString();
      process.stderr.write(text);
      if (found) return;
      log += text;
      const match = log.match(URL_LINE);
      if (match) {
        found = true;
        resolve({ child, url: match[1], origin: new URL(match[1]).origin });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!found) reject(new Error(`hollow exited (code ${code}) before serving:\n\n${log.trim()}`));
      else if (!quitting && backend?.child === child) showError(`hollow stopped (code ${code}).`);
    });
  });
}

function stopBackend() {
  const current = backend;
  backend = null;
  if (!current || current.child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => current.child.kill("SIGKILL"), 5000);
    current.child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    current.child.kill("SIGINT"); // hollow saves the running turn on SIGINT
  });
}

function showError(message) {
  if (!win) return;
  const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;padding:32px;background:#161618;color:#ececef;
    font:14px/1.5 system-ui,sans-serif"><h2 style="margin-top:0">hollow could not start</h2>
    <pre style="white-space:pre-wrap;color:#ff9a9a">${message.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c])}</pre>
    <p style="opacity:.7">Fix the problem, then use View → Restart hollow (Ctrl+Shift+R).</p></body>`;
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

async function launch() {
  await stopBackend();
  win.setTitle(`hollow — ${workdir}`);
  try {
    backend = await startBackend(workdir);
    await win.loadURL(backend.url);
  } catch (error) {
    showError(String(error?.message ?? error));
  }
}

async function openFolder() {
  const result = await dialog.showOpenDialog(win, { defaultPath: workdir, properties: ["openDirectory"] });
  if (result.canceled || !result.filePaths[0]) return;
  workdir = result.filePaths[0];
  await launch();
}

function sameOrigin(url) {
  try {
    return backend !== null && new URL(url).origin === backend.origin;
  } catch {
    return false;
  }
}

function buildMenu() {
  const isMac = process.platform === "darwin";
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(isMac ? [{ role: "appMenu" }] : []),
      {
        label: "File",
        submenu: [
          { label: "Open Folder…", accelerator: "CmdOrCtrl+O", click: openFolder },
          { type: "separator" },
          isMac ? { role: "close" } : { role: "quit" },
        ],
      },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          { label: "Restart hollow", accelerator: "CmdOrCtrl+Shift+R", click: launch },
          {
            label: "Safe Mode UI (built-in page)",
            click: () => backend && win.loadURL(backend.url.replace("/#token=", "/_safe/#token=")),
          },
          { type: "separator" },
          { role: "reload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { role: "windowMenu" },
    ]),
  );
}

app.whenReady().then(async () => {
  buildMenu();
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: "#161618",
    // The page has its own header; the File/View menu stays one Alt press away.
    autoHideMenuBar: true,
    title: "hollow",
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // Pages may set <title>; keep the folder visible instead.
  win.on("page-title-updated", (event) => event.preventDefault());
  // Links leave the app for the system browser; the window only ever shows hollow's own origin.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (sameOrigin(url)) return;
    event.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });
  win.on("closed", () => {
    win = null;
  });
  await launch();
});

app.on("window-all-closed", () => app.quit());
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => app.quit());

app.on("before-quit", (event) => {
  if (quitting) return;
  quitting = true;
  if (!backend) return;
  event.preventDefault();
  stopBackend().finally(() => app.quit());
});
