// A recording session: one folder per take-set with the event log, TTS wavs, the recordings, and post outputs.
import { ipcMain } from "electron";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config";
import { obs } from "./obs";
import { capture } from "./capture";
import { broadcast } from "./index";

export interface SessionMeta {
  /** "teach": recorded without a script (the Teach tab); scriptPath is then the lesson page */ kind?: "teach";
  dir: string; name: string; scriptPath: string; startedAt: number; stoppedAt?: number; recordStart?: number;
  files: { desktop?: string; cam?: string; mic?: string };
  /** source position for desktop time t is t + offset (seconds) */
  camOffset?: number; micOffset?: number;
  capture?: { backend: "gstreamer" | "obs"; encoder?: string; first?: Record<string, number>; stopError?: string;
    /** capture stopped mid-take (wall ms) and why — the files end there */ lostAt?: number; lostWhy?: string;
    /** which sources this take recorded at all */ srcs?: string[];
    /** sources finalised on purpose part way through (wall ms): the camera and
     *  the mic when the drawn avatar took the shot over */ dropped?: Record<string, number> };
}
let current: { meta: SessionMeta; events: any[]; flushTimer?: NodeJS.Timeout } | null = null;
export const currentSession = () => current?.meta ?? null;

/** Session dir: <recordingsRoot>/<Course short>/<Week>/<Lesson>/<timestamp>/ derived from the script path. */
function sessionDirFor(scriptPath: string): { dir: string; name: string } {
  const parts = scriptPath.split(path.sep);
  const i = parts.indexOf("Course");
  const course = i > 0 ? parts[i - 1] : "Misc";
  const week = i > 0 ? parts[i + 1] ?? "" : "";
  const lesson = i > 0 ? parts[i + 2] ?? "" : path.basename(path.dirname(scriptPath));
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
  const cfg = loadConfig();
  const code = course.split(" - ")[0].trim();
  const folder = cfg.courseFolders?.[code] || code; // "CS235" → "MySQL"
  const name = [folder, week, lesson].filter(Boolean).join(" / ");
  const dir = path.join(cfg.recordingsRoot, folder, week, lesson, stamp);
  return { dir, name };
}

function flush() {
  if (!current) return;
  const { meta, events } = current;
  fs.writeFileSync(path.join(meta.dir, "session.json"), JSON.stringify({ meta, events }, null, 1));
}
function pushEvent(ev: any) {
  if (!current) return;
  current.events.push(ev);
  clearTimeout(current.flushTimer); current.flushTimer = setTimeout(flush, 500);
}

export async function startSession(scriptPath: string, srcs?: string[], kind?: "teach") {
  if (current) await stopSession();
  let { dir, name } = sessionDirFor(scriptPath);
  // the folder is named to the minute: a second take inside the same minute used to record over the first one
  for (let i = 2, base = dir; fs.existsSync(path.join(dir, "session.json")); i++) dir = `${base}-${i}`;
  fs.mkdirSync(dir, { recursive: true });
  if (!kind) try { fs.copyFileSync(scriptPath, path.join(dir, "Script.yml")); } catch {}
  const meta: SessionMeta = { ...(kind ? { kind } : {}), dir, name, scriptPath, startedAt: Date.now(), files: {} };
  if (loadConfig().capture.backend === "obs") {
    // OBS: the returned timestamp is our t=0 for the desktop file; post aligns the cam by audio
    const rec = await obs.startRecording(dir);
    Object.assign(meta, { recordStart: rec.startedAt, startedAt: rec.startedAt, files: rec.files, capture: { backend: "obs" } });
  } else {
    // one clock for all three files: t=0 is the desktop file's first frame, offsets place cam and mic against it
    const rec = await capture.startRecording(dir, srcs);
    Object.assign(meta, { recordStart: rec.startedAt, startedAt: rec.startedAt, files: rec.files, camOffset: rec.camOffset, micOffset: rec.micOffset, capture: { backend: "gstreamer", encoder: capture.encoder, first: rec.first, srcs: srcs ?? ["desktop", "cam", "mic"] } });
  }
  current = { meta, events: [] };
  flush();
  return { dir, startedAt: meta.startedAt };
}

export async function stopSession() {
  if (!current) return;
  const meta = current.meta;
  if (meta.capture?.backend === "obs") {
    const files = await obs.stopRecording().catch(() => ({} as any));
    meta.files = { ...meta.files, ...files };
  } else {
    const r = await capture.stopRecording().catch((e: Error) => { meta.capture = { ...meta.capture!, stopError: e.message }; return {} as Partial<import("./capture").RecordTiming>; });
    if (r.files) meta.files = { ...meta.files, ...r.files };
    // a camera that came up late only has its first frame time now
    if (r.startedAt) Object.assign(meta, { startedAt: r.startedAt, recordStart: r.startedAt, camOffset: r.camOffset, micOffset: r.micOffset, capture: { ...meta.capture!, first: r.first } });
  }
  meta.stoppedAt = Date.now();
  flush(); current = null;
}

export function registerSessionIpc() {
  ipcMain.handle("session:start", (_e, { scriptPath, srcs }) => startSession(scriptPath, srcs));
  ipcMain.handle("session:stop", () => stopSession());
  // the drawn avatar has taken the shot over: end the camera and the mic here
  ipcMain.handle("session:drop", (_e, { srcs }) => (currentSession() ? capture.dropSources(srcs ?? []) : []));
  ipcMain.handle("session:event", (_e, ev) => pushEvent(ev));
  ipcMain.handle("session:current", () => currentSession());
  /** Bytes written to the screen recording so far.
   *
   *  The only honest answer to "is this actually recording?". A ScreenCast
   *  node that negotiated against a sleeping output stays "live", emits no
   *  frames, and leaves a 0-byte file after a take that read every line of
   *  the script (2026-11-04). Thumbnails were the wrong thing to ask: they
   *  come and go with the preview. The file does not lie. */
  ipcMain.handle("session:screenBytes", () => {
    const s = currentSession();
    if (!s?.dir) return null;
    try {
      const f = fs.readdirSync(s.dir).filter((n) => /^desktop.*\.(mkv|mp4)$/.test(n));
      if (!f.length) return null;
      return Math.max(...f.map((n) => { try { return fs.statSync(path.join(s.dir, n)).size; } catch { return 0; } }));
    } catch { return null; }
  });
  // the Kdenlive generator drops a "camera froze here" guide at each of these
  capture.onFreeze = (src, reason, at) => pushEvent({ kind: "freeze", t: Math.round(at), src, reason });
  // a source that ended on purpose: post needs to read the short track as
  // deliberate rather than as a dropout
  capture.onDropped = (src, _path, at) => {
    if (!current) return;
    current.meta.capture = { ...current.meta.capture!, dropped: { ...(current.meta.capture?.dropped ?? {}), [src]: Math.round(at) } };
    pushEvent({ kind: "source-end", t: Math.round(at), src });
    flush();
  };
  // the take keeps running in the prompter, but nothing is being recorded any more: say so, loudly, and
  // leave a mark in the session so post refuses to build a project from it without explaining why
  capture.onLost = (why) => {
    if (!current) return;
    const t = Date.now();
    current.meta.capture = { ...current.meta.capture!, lostAt: current.meta.capture?.lostAt ?? t, lostWhy: current.meta.capture?.lostWhy ?? why };
    pushEvent({ kind: "capture-lost", t, why });
    broadcast("capture:lost", why);
  };
}
