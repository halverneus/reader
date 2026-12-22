import { app, BrowserWindow, ipcMain, dialog, shell } from "electron";
import path from "node:path";
import fs from "node:fs";
import { loadConfig, saveConfig } from "./config";
import { installUserGestures, loadUserGestures, saveUserGestures } from "../shared/gestures";
import { BUILTIN_GESTURES } from "../../glitch/dev-hands-data";
import { registerScriptIpc } from "./scripts";
import { registerTtsIpc, pollKokoro, startKokoroContainer, stopKokoroContainer, kokoroState, pollDevVoice, startDevVoice, stopDevVoice } from "./tts";
import { registerVmIpc } from "./vm";
import { registerSessionIpc, stopSession } from "./session";
import { registerObsIpc, obs } from "./obs";
import { registerCaptureIpc, capture } from "./capture";
import { registerAssistIpc } from "./assist";
import { registerPostIpc } from "./post";
import { registerDiagnoseIpc } from "./diagnose";
import { startBridge, stopBridge, setOpenScript, registerBridgeIpc } from "./bridge";
import { installContextMenu } from "./context-menu";
import { openLinksOutside } from "./links";
import { loadAutorunPlan, registerAutorunIpc } from "./autorun";
import { registerTeachIpc, stopTeachJob } from "./teach";

let win: BrowserWindow | null = null;
let headlessMode = false;
app.commandLine.appendSwitch("ozone-platform-hint", "auto");
app.setName("Metrik Studio");
// Two windows means two recorders fighting over the phone camera ("Device or resource busy"); focus the first instead.
const guiMode = !["--post", "--obs-setup", "--diagnose"].some((f) => process.argv.includes(f)) && !process.env.STUDIO_SHOT;
if (guiMode && !app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

function createWindow() {
  win = new BrowserWindow({
    width: 1600, height: 1000, minWidth: 1100, minHeight: 700,
    title: "Metrik Studio",
    icon: path.join(__dirname, "../renderer/icon-256.png"),
    backgroundColor: "#12141f",
    // spellcheck is Chromium's default, but the squiggles under Jeromy's
    // dialogue are a feature here rather than an accident of the platform.
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: false, spellcheck: true },
  });
  win.setMenuBarVisibility(false);
  installContextMenu(win);
  openLinksOutside(win);
  win.loadFile(path.join(__dirname, "../renderer/index.html"));
  win.on("closed", () => (win = null));
  // Dev aid: STUDIO_SHOT=/path.png [STUDIO_TAB=record] captures the window after load and quits.
  if (process.env.STUDIO_SHOT) {
    win.webContents.on("console-message", (_e, level, msg) => { if (level >= 2) process.stderr.write(`[renderer] ${msg}\n`); });
    win.webContents.on("did-finish-load", async () => {
      if (process.env.STUDIO_JS) { await new Promise((r) => setTimeout(r, 1500)); await win!.webContents.executeJavaScript(process.env.STUDIO_JS!).catch((e) => process.stderr.write(`[js] ${e.message}\n`)); }
      if (process.env.STUDIO_TAB) await win!.webContents.executeJavaScript(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"${{ script: 1, record: 2, post: 3, voice: 4, gestures: 5, settings: 6 }[process.env.STUDIO_TAB!] ?? 1}",ctrlKey:true}))`).catch(() => {});
      await new Promise((r) => setTimeout(r, 2500));
      const img = await win!.webContents.capturePage();
      fs.writeFileSync(process.env.STUDIO_SHOT!, img.toPNG());
      app.quit();
    });
  }
}

/** Headless modes: `metrik-studio --post <sessionDir> [all|align|matte|glitch|project]` and `--diagnose`. */
async function headless(): Promise<boolean> {
  const argv = process.argv.slice(1);
  headlessMode = argv.includes("--post") || argv.includes("--obs-setup") || argv.includes("--diagnose");
  const pi = argv.indexOf("--post");
  if (pi >= 0) {
    const dir = argv[pi + 1], what = argv[pi + 2] ?? "all";
    const { runPipeline } = await import("./post/pipeline");
    try { await runPipeline(dir, what, (s) => process.stdout.write(s.map((x) => `[${x.state}] ${x.label}${x.detail ? " — " + x.detail : ""}`).join("\n") + "\n"), (l) => process.stdout.write(l)); process.exitCode = 0; }
    catch (e: any) { process.stderr.write(`FAILED: ${e.message}\n`); process.exitCode = 1; }
    app.quit(); return true;
  }
  if (argv.includes("--obs-setup")) {
    const { obs } = await import("./obs");
    try { if (!(await obs.connect())) { await obs.launchObs(); for (let i = 0; i < 90 && !(await obs.connect()); i++) await new Promise((r) => setTimeout(r, 1000)); } const notes = await obs.setup(); process.stdout.write(notes.join("\n") + "\n"); await new Promise((r) => setTimeout(r, 1500)); process.stdout.write(JSON.stringify({ connected: obs.connected, recording: obs.recording, message: obs.message }) + "\n"); }
    catch (e: any) { process.stderr.write(`FAILED: ${e.message}\n`); process.exitCode = 1; }
    app.quit(); return true;
  }
  if (argv.includes("--diagnose")) {
    const { diagnose } = await import("./diagnose");
    process.stdout.write(JSON.stringify(await diagnose(), null, 2) + "\n");
    app.quit(); return true;
  }
  return false;
}

installUserGestures();   // before anything renders or validates a script

app.whenReady().then(async () => {
  if (await headless()) return;
  ipcMain.handle("config:get", () => loadConfig());
  // the hand gestures he authors in the Gestures tab
  ipcMain.handle("gestures:get", () => ({ builtin: BUILTIN_GESTURES, user: loadUserGestures() }));
  ipcMain.handle("gestures:set", (_e, table) => saveUserGestures(table));
  ipcMain.handle("config:set", async (_e, patch) => {
    const before = loadConfig().capture.backend;
    const cfg = saveConfig(patch);
    const cap = patch?.capture;
    if (cap && cfg.capture.backend !== before) { if (cfg.capture.backend === "obs") await capture.quit(false); else capture.start(); }
    // the key only drives the preview + Kdenlive; anything else changes the pipelines
    else if (cap && cfg.capture.backend === "gstreamer" && Object.keys(cap).some((k) => k !== "key")) capture.reconfigure();
    return cfg;
  });
  ipcMain.handle("dialog:openFile", async (_e, opts) => {
    const r = await dialog.showOpenDialog(win!, { properties: ["openFile"], filters: opts?.filters, defaultPath: opts?.defaultPath });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle("dialog:openDir", async (_e, defaultPath) => {
    const r = await dialog.showOpenDialog(win!, { properties: ["openDirectory"], defaultPath });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle("shell:openPath", (_e, p) => shell.openPath(p));
  ipcMain.handle("fs:exists", (_e, p) => fs.existsSync(p));
  ipcMain.handle("outro:preview", () => { const w = new BrowserWindow({ width: 1280, height: 720, title: "Outro preview", backgroundColor: "#04070f", useContentSize: true }); w.setMenuBarVisibility(false); w.loadFile(path.join(__dirname, "../renderer/outro.html"), { query: { preview: "1" } }); w.webContents.on("did-finish-load", () => w.webContents.insertCSS("html,body{width:100%;height:100%}#stage{transform:scale(calc(100vw / 1920));transform-origin:0 0}")); });
  ipcMain.handle("config:get:override", () => process.env.STUDIO_OPEN ?? null);
  registerScriptIpc(); registerTtsIpc(); registerVmIpc(); registerSessionIpc(); registerObsIpc(); registerCaptureIpc(); registerAssistIpc(); registerPostIpc(); registerDiagnoseIpc(); registerAutorunIpc(); registerTeachIpc();
  loadAutorunPlan();
  // outside tools ask what is open before they write to it; GUI only
  ipcMain.handle("bridge:state", (_e, f: string | undefined, dirty: boolean, hash?: string) => setOpenScript(f, dirty, hash));
  // guiMode only: a --diagnose or STUDIO_SHOT run must not overwrite the
  // bridge file of the real instance and then delete it on the way out
  if (guiMode) { registerBridgeIpc(); startBridge(); }
  createWindow();

  // Background services: Kokoro TTS container + the capture engine (or OBS connection attempts on the legacy backend)
  const cfg = loadConfig();
  if (cfg.capture.backend === "obs") obs.connect(); else capture.start();
  if ((await pollKokoro()) !== "ready" && cfg.kokoro.autoStart) startKokoroContainer();
  // Dev's cloned voice runs at about real time, so it has to be up and warm
  // before anyone records rather than started on the first line.
  if ((await pollDevVoice()).state !== "ready" && cfg.devVoice?.autoStart) startDevVoice();
  setInterval(() => { pollKokoro(); }, 3000);
  setInterval(() => { if (loadConfig().capture.backend !== "obs") return; if (!obs.connected) obs.connect(); else obs.pushStatus(); }, 4000);

  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on("window-all-closed", () => { if (!headlessMode) app.quit(); });
app.on("will-quit", () => { if (guiMode) stopBridge(); });
// hold the quit until a running recording is stopped and its files are finalised
let quitReady = false;
app.on("before-quit", (e) => {
  if (quitReady) return;
  e.preventDefault();
  (async () => {
    stopTeachJob();
    await stopSession().catch(() => {});
    await capture.quit().catch(() => {});
    if (loadConfig().kokoro.autoStart) stopKokoroContainer();
    stopDevVoice();
    quitReady = true; app.quit();
  })();
});

export const mainWindow = () => win;
export function broadcast(channel: string, payload: any) { for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, payload); }
export { kokoroState };
