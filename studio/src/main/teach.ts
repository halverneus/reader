// The Teach tab: record a lesson without a script, then clean it up automatically.
//
// Recording is the same engine and the same session folder as a scripted take (session.ts, capture.ts); only the script is
// missing. The clean-up is recorder/teach_edit.py, run by uv so its speech model never touches the system python:
//   analyze  → edit.json, a list of proposed cuts the view shows and lets him switch off
//   render   → an MP4 and an SRT in post.renderDir
// The recordings themselves are never changed, so a bad cut is a checkbox and another render, not a lost take.
import { ipcMain, Notification, powerSaveBlocker, shell } from "electron";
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
import { pickThumbnail } from "./post/kdenlive";
import { camRect, lessonFor, same, sections, SPOTS, startSpot, youtubeIds, type CamSpot, type Edit } from "../shared/teach";

export interface Lesson { /** what its video file is called */ base: string; page: string; course: string; week: string; lesson: string; hasVideo: boolean; recorded: boolean }
export interface TeachRow { dir: string; name: string; startedAt: number; seconds: number; analyzed: boolean; video: string | null; /** cuts changed after the video was made */ stale: boolean; editedAt: number; error?: string; lost?: string }

const read = (f: string) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const json = (f: string) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const mtime = (f: string) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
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
    out.push({ page, base: lessonBase(page)!, course, week, lesson, hasVideo: !html.includes("/embed/PLACEHOLDER"), recorded: done.has([loadConfig().courseFolders?.[code] || code, week, lesson].join(" / ")) });
  }
  return out;
}

export function listTeachSessions(): TeachRow[] {
  const out: TeachRow[] = [];
  const walk = (d: string, depth: number) => {
    const j = fs.existsSync(path.join(d, "session.json")) ? json(path.join(d, "session.json")) : null;
    if (j) {
      if (j.meta?.kind !== "teach" || currentSession()?.dir === d) return;
      const m = j.meta, editedAt = Math.floor(mtime(path.join(d, "edit.json"))), video = m.render && fs.existsSync(m.render) ? m.render : null;
      out.push({ dir: d, name: m.name, startedAt: m.startedAt, seconds: m.stoppedAt ? (m.stoppedAt - m.startedAt) / 1000 : 0, analyzed: !!editedAt, editedAt, video, stale: !!video && editedAt > (m.renderedAt ?? mtime(video)), error: errors.get(d), lost: m.capture?.lostWhy });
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

type What = "analyze" | "render" | "all";
interface Item { dir: string; what: What; done: () => void; fail: (e: Error) => void }
let job: { dir: string; what: What; phase: "analyze" | "render"; child?: ChildProcess; cancelled?: boolean; yielded?: boolean } | null = null;
// one at a time, and never while recording: whatever is asked for meanwhile waits here
let queue: Item[] = [], starting = false, awake = -1, retry: NodeJS.Timeout | undefined;
const errors = new Map<string, string>();
let last: any = null;
const progress = (p: any) => { last = { ...p, phase: job?.phase, queue: queue.map((q) => q.dir) }; broadcast("teach:progress", last); };
const kill = () => { if (!job) return; job.cancelled = true; try { if (job.child?.pid) process.kill(-job.child.pid, "SIGTERM"); } catch {} };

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

function options(meta?: any) {
  const c = loadConfig(), t = c.teach, music = t.musicFile || path.join(c.brandingDir, "music.wav");
  const thumb = t.thumbnail && meta ? pickThumbnail({ meta }, c) : undefined;
  return JSON.stringify({ pause: t.pause, thumbnail: thumb ? path.join(c.brandingDir, thumb) : "", music: t.music && fs.existsSync(music) ? music : "", musicLufs: t.musicLufs, camera: t.camera,
    spot: startSpot(t), rects: Object.fromEntries((Object.keys(SPOTS) as CamSpot[]).map((s) => [s, camRect(s, c.dev.rect)])), key: t.greenScreen ? c.capture.key : null });
}

/** "CS229 Week 03 - 01 - Functions": the folder names, so the file (and the YouTube title made from it) says which page it belongs to. */
function lessonBase(page: string): string | null {
  const parts = String(page).split(path.sep), i = parts.indexOf("Course");
  return i > 0 ? parts[i - 1].split(" - ")[0].trim() + " " + parts[i + 1] + " - " + parts[i + 2] : null;
}
function outputFor(dir: string, meta: any): string {
  if (meta.render && fs.existsSync(path.dirname(meta.render))) return meta.render;
  const base = lessonBase(meta.scriptPath) ?? meta.name.replace(/ \/ /g, " - ");
  const out = path.join(loadConfig().post.renderDir, base + ".mp4");
  // a second recording of the same lesson must not replace the first one's video
  return fs.existsSync(out) ? path.join(loadConfig().post.renderDir, base + " (" + path.basename(dir) + ").mp4") : out;
}

/** Do it now, or as soon as what is running (or being recorded) is finished. Settles when it is done. */
function runJob(dir: string, what: What): Promise<void> {
  checked(dir); errors.delete(dir);
  return new Promise((done, fail) => {
    if (queue.some((q) => q.dir === dir && q.what === what)) return done();
    queue.push({ dir, what, done, fail });
    if (job) progress(last); else pump();
  });
}

function pump() {
  clearTimeout(retry);
  const idle = !job && !queue.length;
  // he starts a batch and walks away: the computer must not go to sleep on it
  if (idle && awake >= 0) { powerSaveBlocker.stop(awake); awake = -1; }
  if (job || !queue.length) return;
  if (starting || currentSession()) { progress({ state: "waiting", msg: queue.length + " waiting until you stop recording" }); retry = setTimeout(pump, 3000); return; }
  if (awake < 0) awake = powerSaveBlocker.start?.("prevent-app-suspension") ?? -1;
  work(queue.shift()!);
}

async function work(item: Item) {
  const { dir, what } = item; let end = item.done;
  job = { dir, what, phase: "analyze" };
  try {
    const session = checked(dir), have = fs.existsSync(path.join(dir, "edit.json"));
    // "all" keeps cuts that were already found: he may have changed them
    if (what === "analyze" || (what === "all" && !have)) {
      progress({ dir, what, state: "running", msg: "cleaning up the sound", p: 0 });
      await cleanMic(dir, session, () => {});
      await engine(dir, "analyze", [dir, "--opts", options()]);
    }
    let video: string | undefined;
    if (what !== "analyze") {
      job.phase = "render"; const renderedAt = Date.now();
      video = outputFor(dir, session.meta);
      progress({ dir, what, state: "running", msg: "making the video", p: 0 });
      fs.mkdirSync(path.dirname(video), { recursive: true });
      await engine(dir, "render", [dir, video, "--opts", options(session.meta)]);
      const f = path.join(dir, "session.json"), j = json(f); Object.assign(j.meta, { render: video, renderedAt }); fs.writeFileSync(f, JSON.stringify(j, null, 1));
    }
    progress({ dir, what, state: "done", msg: video ? "Video ready: " + path.basename(video) : "Cuts are ready to check", p: 1, video });
    if (video && Notification.isSupported()) new Notification({ title: "Metrik Studio", body: "Video ready: " + path.basename(video) + (queue.length ? " (" + queue.length + " to go)" : "") }).show();
  } catch (e: any) {
    if (job.yielded) { queue.unshift(item); end = () => {}; }   // recording comes first; it starts over afterwards
    else {
      if (!job.cancelled) errors.set(dir, e.message);
      progress({ dir, what, state: "failed", msg: e.message }); end = () => item.fail(e);
    }
  }
  job = null; end(); pump();
}

function readEdits(dir: string): any { checked(dir); return json(path.join(dir, "edit.json")); }
function writeEdits(dir: string, e: any) { const f = path.join(dir, "edit.json"); fs.writeFileSync(f + ".tmp", JSON.stringify(e, null, 1)); fs.renameSync(f + ".tmp", f); }

/** Where the camera is, for the little viewer: [{at, rect}], the same rule as camera_spots() in teach_edit.py. */
function cameraMoves(meta: any, events: any[]) {
  const c = loadConfig(), base = meta.recordStart ?? meta.startedAt, ev = (events ?? []).filter((e) => e.kind === "cam" && e.to in SPOTS).sort((a, b) => a.t - b.t);
  const list: [number, CamSpot][] = ev.length < 2 ? [[0, startSpot(c.teach)]] : ev.map((e, i) => [i ? (e.t - base) / 1000 : 0, e.to]);
  return list.map(([at, s]) => ({ at, rect: camRect(s, c.dev.rect) }));
}

/** The title YouTube has for each video. Works for unlisted ones, needs no account. */
async function lookUp(text: string) {
  const lessons = listLessons();
  return Promise.all(youtubeIds(text).map(async (id) => {
    let title = "", error = "";
    try {
      const r = await fetch("https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent("https://www.youtube.com/watch?v=" + id), { signal: AbortSignal.timeout(10000) });
      if (r.ok) title = ((await r.json()) as any).title ?? ""; else error = r.status === 401 || r.status === 403 ? "private, so students could not watch it: set it to Unlisted" : "YouTube does not know this video (" + r.status + ")";
    } catch { error = "could not reach YouTube"; }
    return { id, title, error, page: (title && lessonFor(title, lessons)?.page) || "" };
  }));
}

function lessonPage(page: string): string {
  const root = path.resolve(loadConfig().scriptsRoot), p = path.resolve(page);
  if (!p.startsWith(root + path.sep) || path.basename(p) !== "Content.html") throw new Error("not a lesson page");
  return p;
}
function linkVideo(page: string, id: string) {
  const p = lessonPage(page), html = read(p), slot = /(youtube\.com\/embed\/)[\w-]+/g;
  if (!/^[\w-]{11}$/.test(id)) throw new Error("not a YouTube video: " + id);
  if ((html.match(slot) ?? []).length !== 1) throw new Error("this page does not have exactly one video: " + p);
  fs.writeFileSync(p + ".tmp", html.replace(slot, (_m, a) => a + id)); fs.renameSync(p + ".tmp", p);
}

export function registerTeachIpc() {
  ipcMain.handle("teach:lessons", () => listLessons());
  ipcMain.handle("teach:sessions", () => listTeachSessions());
  ipcMain.handle("teach:page", (_e, page: string) => {
    return read(lessonPage(page));
  });
  ipcMain.handle("teach:start", async (_e, page: string) => {
    if (job?.phase === "render") throw new Error("A video is being made, which would slow the recording down. Wait, or cancel it.");
    starting = true;
    if (job) { job.yielded = true; kill(); }   // finding cuts takes minutes and can wait
    try { return await startSession(page, loadConfig().teach.camera ? ["desktop", "cam", "mic"] : ["desktop", "mic"], "teach"); }
    finally { starting = false; pump(); }
  });
  ipcMain.handle("teach:run", (_e, dir: string, what: What) => runJob(dir, what));
  /** Everything that has no video yet, or whose cuts changed since. */
  ipcMain.handle("teach:runAll", () => { const todo = listTeachSessions().filter((s) => !s.lost && (!s.video || s.stale)).reverse(); for (const s of todo) runJob(s.dir, "all").catch(() => {}); return todo.length; });
  ipcMain.handle("teach:cancel", () => { const rest = queue; queue = []; for (const q of rest) q.fail(new Error("cancelled")); if (job) kill(); else progress({ state: "failed", msg: "cancelled" }); });
  ipcMain.handle("teach:progress", () => (job || queue.length ? last : null));
  ipcMain.handle("teach:edits", (_e, dir: string) => {
    const { meta, events } = checked(dir), e = json(path.join(dir, "edit.json")), file = (k: string) => [meta.files?.[k], path.join(dir, k === "desktop" ? "desktop.mkv" : "cam.mkv")].find((f) => f && fs.existsSync(f));
    return e ? { duration: e.duration, edits: e.edits.filter((x: Edit) => x.kind !== "manual"), said: sections(e.words ?? [], e.edits, e.duration), micOffset: e.micOffset, camOffset: meta.camOffset ?? 0,
      desktop: file("desktop"), cam: loadConfig().teach.camera ? file("cam") : undefined, moves: cameraMoves(meta, events), keyed: loadConfig().teach.greenScreen, mic: [path.join(dir, "mic-clean.flac"), meta.files?.mic, path.join(dir, "mic.flac")].find((f) => f && fs.existsSync(f)) } : null;
  });
  ipcMain.handle("teach:toggle", (_e, dir: string, id: number, on: boolean) => {
    const e = readEdits(dir); for (const x of e.edits) if (x.id === id) x.on = !!on;
    writeEdits(dir, e);
  });
  // he takes out something he said (or puts it back)
  ipcMain.handle("teach:keep", (_e, dir: string, s: { from: number; to: number; text: string }, keep: boolean) => {
    const e = readEdits(dir); if (!(s.to > s.from)) throw new Error("nothing to cut there");
    e.edits = e.edits.filter((x: Edit) => !(x.kind === "manual" && same(x, s)));
    if (!keep) e.edits.push({ id: Math.max(0, ...e.edits.map((x: Edit) => x.id)) + 1, kind: "manual", from: s.from, to: s.to, on: true, text: s.text, next: "", note: "taken out by hand" });
    e.edits.sort((a: Edit, b: Edit) => a.from - b.from); writeEdits(dir, e);
  });
  ipcMain.handle("teach:lookUp", (_e, text: string) => lookUp(text));
  ipcMain.handle("teach:link", (_e, page: string, id: string) => linkVideo(page, id));
  ipcMain.handle("teach:youtube", () => shell.openExternal("https://studio.youtube.com"));
  ipcMain.handle("teach:showVideos", () => shell.openPath(loadConfig().post.renderDir));
  ipcMain.handle("teach:reveal", (_e, p: string) => shell.showItemInFolder(p));
  ipcMain.handle("teach:trash", async (_e, dir: string) => { checked(dir); if (job?.dir === dir || queue.some((q) => q.dir === dir)) throw new Error("That recording is being worked on"); await shell.trashItem(dir); });
}
export const stopTeachJob = () => { queue = []; kill(); };
