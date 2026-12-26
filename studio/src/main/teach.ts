// The Teach tab: record a lesson without a script, then clean it up automatically.
//
// Recording is the same engine and the same session folder as a scripted take (session.ts, capture.ts); only the script is
// missing. The clean-up is recorder/teach_edit.py, run by uv so its speech model never touches the system python:
//   analyze  → edit.json, a list of proposed cuts the view shows and lets him switch off
//   render   → an MP4 and an SRT in post.renderDir
// The recordings themselves are never changed, so a bad cut is a checkbox and another render, not a lost take.
import { ipcMain, Notification, shell } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { loadConfig } from "./config";
import { recorderScript } from "./capture";
import { broadcast } from "./index";
import { cleanMic } from "./post/clean-audio";
import { currentSession, startSession } from "./session";
import { camRect, SPOTS, startSpot, type CamSpot } from "../shared/teach";

export interface Lesson { page: string; course: string; week: string; lesson: string; hasVideo: boolean; recorded: boolean }
export interface TeachRow { dir: string; name: string; startedAt: number; seconds: number; analyzed: boolean; video: string | null; lost?: string }

const read = (f: string) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const json = (f: string) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const dirs = (d: string) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort(); } catch { return []; } };

/** Every lesson page: <scriptsRoot>/<course>/Course/<week>/<lesson>/Content.html */
export function listLessons(): Lesson[] {
  const root = loadConfig().scriptsRoot, done = new Set(listTeachSessions().map((s) => s.name)), out: Lesson[] = [];
  for (const course of dirs(root)) for (const week of dirs(path.join(root, course, "Course"))) for (const lesson of dirs(path.join(root, course, "Course", week))) {
    const page = path.join(root, course, "Course", week, lesson, "Content.html");
    if (!fs.existsSync(page)) continue;
    const html = read(page);
    // pages with no video slot at all (week intros, installs) are not lessons to record
    if (!html.includes("youtube.com/embed/")) continue;
    const code = course.split(" - ")[0].trim();
    out.push({ page, course, week, lesson, hasVideo: !html.includes("/embed/PLACEHOLDER"), recorded: done.has([loadConfig().courseFolders?.[code] || code, week, lesson].join(" / ")) });
  }
  return out;
}

export function listTeachSessions(): TeachRow[] {
  const out: TeachRow[] = [];
  const walk = (d: string, depth: number) => {
    const j = fs.existsSync(path.join(d, "session.json")) ? json(path.join(d, "session.json")) : null;
    if (j) {
      if (j.meta?.kind !== "teach" || currentSession()?.dir === d) return;
      const m = j.meta;
      out.push({ dir: d, name: m.name, startedAt: m.startedAt, seconds: m.stoppedAt ? (m.stoppedAt - m.startedAt) / 1000 : 0, analyzed: fs.existsSync(path.join(d, "edit.json")), video: m.render && fs.existsSync(m.render) ? m.render : null, lost: m.capture?.lostWhy });
      return;
    }
    if (depth < 5) for (const e of dirs(d)) walk(path.join(d, e), depth + 1);
  };
  walk(loadConfig().recordingsRoot, 0);
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

function checked(dir: string): any {
  const root = path.resolve(loadConfig().recordingsRoot), d = path.resolve(dir), j = json(path.join(d, "session.json"));
  if (!d.startsWith(root + path.sep) || j?.meta?.kind !== "teach") throw new Error("Not a Teach recording: " + dir);
  if (currentSession()?.dir === d) throw new Error("That one is still recording. Stop it first.");
  return j;
}

function uv(): string {
  const c = ["/home/linuxbrew/.linuxbrew/bin/uv", path.join(os.homedir(), ".local/bin/uv"), path.join(os.homedir(), ".cargo/bin/uv"), "/usr/bin/uv"].find((p) => fs.existsSync(p));
  if (!c) throw new Error("uv is not installed (brew install uv); the clean-up needs it");
  return c;
}

let job: { dir: string; what: string; child?: ChildProcess; cancelled?: boolean } | null = null;
let last: any = null;
const progress = (p: any) => { last = p; broadcast("teach:progress", p); };

function engine(dir: string, what: string, args: string[]): Promise<void> {
  const script = path.join(path.dirname(recorderScript()), "teach_edit.py");
  return new Promise((resolve, reject) => {
    // cancelled (or Studio is quitting) while the sound was being cleaned: there was no child to kill yet, so stop here
    if (job!.cancelled) throw new Error("cancelled");
    // a menu launch may not have Homebrew on PATH, and ffmpeg lives there
    const env = { ...process.env, PATH: (process.env.PATH ?? "") + ":/home/linuxbrew/.linuxbrew/bin:" + path.join(os.homedir(), ".local/bin") };
    delete (env as any).PYTHONHOME; delete (env as any).PYTHONPATH; delete (env as any).LD_LIBRARY_PATH;   // AppImage leftovers
    const child = spawn(uv(), ["run", "--quiet", "--script", script, what, ...args], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    job!.child = child; let err = "";
    readline.createInterface({ input: child.stdout! }).on("line", (l) => { try { progress({ dir, what, state: "running", ...JSON.parse(l) }); } catch {} });
    child.stderr!.on("data", (d) => (err = (err + d).slice(-4000)));
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(job?.cancelled ? "cancelled" : err.trim().split("\n").pop() || what + " failed (" + code + ")")));
  });
}

function options() {
  const c = loadConfig(), t = c.teach, music = t.musicFile || path.join(c.brandingDir, "music.wav");
  return JSON.stringify({ pause: t.pause, music: t.music && fs.existsSync(music) ? music : "", musicLufs: t.musicLufs, camera: t.camera,
    spot: startSpot(t), rects: Object.fromEntries((Object.keys(SPOTS) as CamSpot[]).map((s) => [s, camRect(s, c.dev.rect)])), key: t.greenScreen ? c.capture.key : null });
}

/** "CS229 Week 03 - 01 - Functions.mp4": the folder names, so the file says which page it belongs to. */
function outputFor(dir: string, meta: any): string {
  if (meta.render && fs.existsSync(path.dirname(meta.render))) return meta.render;
  const parts = String(meta.scriptPath).split(path.sep), i = parts.indexOf("Course");
  const base = i > 0 ? parts[i - 1].split(" - ")[0].trim() + " " + parts[i + 1] + " - " + parts[i + 2] : meta.name.replace(/ \/ /g, " - ");
  const out = path.join(loadConfig().post.renderDir, base + ".mp4");
  // a second recording of the same lesson must not replace the first one's video
  return fs.existsSync(out) ? path.join(loadConfig().post.renderDir, base + " (" + path.basename(dir) + ").mp4") : out;
}

async function runJob(dir: string, what: "analyze" | "render" | "all") {
  if (job) throw new Error("Still working on another recording");
  if (currentSession()) throw new Error("Stop recording first");
  const session = checked(dir);
  job = { dir, what };
  try {
    if (what !== "render") {
      progress({ dir, what, state: "running", msg: "cleaning up the sound", p: 0 });
      await cleanMic(dir, session, () => {});
      await engine(dir, "analyze", [dir, "--opts", options()]);
    }
    let video: string | undefined;
    if (what !== "analyze") {
      video = outputFor(dir, session.meta);
      progress({ dir, what, state: "running", msg: "making the video", p: 0 });
      fs.mkdirSync(path.dirname(video), { recursive: true });
      await engine(dir, "render", [dir, video, "--opts", options()]);
      const f = path.join(dir, "session.json"), j = json(f); j.meta.render = video; fs.writeFileSync(f, JSON.stringify(j, null, 1));
    }
    progress({ dir, what, state: "done", msg: video ? "Video ready: " + path.basename(video) : "Cuts are ready to check", p: 1, video });
    if (video && Notification.isSupported()) new Notification({ title: "Metrik Studio", body: "Video ready: " + path.basename(video) }).show();
  } catch (e: any) {
    progress({ dir, what, state: "failed", msg: e.message });
    throw e;
  } finally { job = null; }
}

export function registerTeachIpc() {
  ipcMain.handle("teach:lessons", () => listLessons());
  ipcMain.handle("teach:sessions", () => listTeachSessions());
  ipcMain.handle("teach:page", (_e, page: string) => {
    const root = path.resolve(loadConfig().scriptsRoot), p = path.resolve(page);
    if (!p.startsWith(root + path.sep) || path.basename(p) !== "Content.html") throw new Error("not a lesson page");
    return read(p);
  });
  ipcMain.handle("teach:start", async (_e, page: string) => {
    if (job) throw new Error("Wait for the clean-up to finish, or cancel it: it would slow the recording down");
    return startSession(page, loadConfig().teach.camera ? ["desktop", "cam", "mic"] : ["desktop", "mic"], "teach");
  });
  ipcMain.handle("teach:run", (_e, dir: string, what: "analyze" | "render" | "all") => runJob(dir, what));
  ipcMain.handle("teach:cancel", () => { if (job) { job.cancelled = true; try { if (job.child?.pid) process.kill(-job.child.pid, "SIGTERM"); } catch {} } });
  ipcMain.handle("teach:progress", () => (job ? last : null));
  ipcMain.handle("teach:edits", (_e, dir: string) => {
    const { meta } = checked(dir), e = json(path.join(dir, "edit.json"));
    return e ? { duration: e.duration, edits: e.edits, micOffset: e.micOffset, mic: [path.join(dir, "mic-clean.flac"), meta.files?.mic, path.join(dir, "mic.flac")].find((f) => f && fs.existsSync(f)) } : null;
  });
  ipcMain.handle("teach:toggle", (_e, dir: string, id: number, on: boolean) => {
    checked(dir); const f = path.join(dir, "edit.json"), e = json(f);
    for (const x of e?.edits ?? []) if (x.id === id) x.on = !!on;
    fs.writeFileSync(f + ".tmp", JSON.stringify(e, null, 1)); fs.renameSync(f + ".tmp", f);
  });
  ipcMain.handle("teach:reveal", (_e, p: string) => shell.showItemInFolder(p));
  ipcMain.handle("teach:trash", async (_e, dir: string) => { checked(dir); if (job?.dir === dir) throw new Error("That recording is being worked on"); await shell.trashItem(dir); });
}
export const stopTeachJob = () => { if (job) { job.cancelled = true; try { if (job.child?.pid) process.kill(-job.child.pid, "SIGTERM"); } catch {} } };
