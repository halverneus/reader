// Tests for the Teach tab's main-process side: `node dist/cli/teach-test.js`.
//
// The real IPC handlers run here against a stub electron (test/electron-stub.ts) and stand-ins for uv and ffmpeg, in a
// temporary home. Nothing touches a microphone, a camera, a screen or the real config.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerTeachIpc } from "./teach";
import { openLinksOutside } from "./links";
import { findVm } from "./vm";
import { camRect, lessonFor, sections, youtubeIds } from "../shared/teach";
import { micGain } from "../shared/mic";
import { DEFAULTS } from "../shared/config";
import { handlers, opened, sent, setOnSend } from "../../test/electron-stub";

let pass = 0, fail = 0;
const ok = (cond: boolean, label: string, detail = "") => {
  if (cond) { pass++; return; }
  fail++; console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ""}`);
};
const group = (s: string) => console.log(`\n${s}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-teach-"));
const bin = path.join(tmp, ".local/bin"), rec = path.join(tmp, "recordings"), uvLog = path.join(tmp, "uv.log");
process.env.TEACH_TEST_DIR = tmp; process.env.HOME = tmp; process.env.PATH = bin + ":" + process.env.PATH; process.env.UV_LOG = uvLog;
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ recordingsRoot: rec, scriptsRoot: path.join(tmp, "courses"), post: { renderDir: path.join(tmp, "videos") }, obs: { password: "x" } }));
const tool = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n" + body, { mode: 0o755 });
// ffmpeg takes a moment and creates its output, the last argument
tool("ffmpeg", `sleep 0.2\nfor last; do :; done\n[ "$last" = "-" ] || : > "$last"\n`);
// uv: note what was asked for, then do what $FAKE_UV says
tool("uv", `echo "$@" >> "$UV_LOG"\neval "$FAKE_UV"\n`);
// teach.ts looks for Homebrew's uv first; the real one must never run here
const exists = fs.existsSync;
fs.existsSync = ((p: fs.PathLike) => (/^(\/home\/linuxbrew|\/usr\/bin\/uv$)/.test(String(p)) ? false : exists(p))) as typeof fs.existsSync;

registerTeachIpc();
const call = (channel: string, ...a: any[]) => handlers.get(channel)!({}, ...a);
let n = 0;
function session(): string {
  const dir = path.join(rec, "CS229/Week 03/01 - Functions", `take-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "mic.flac"), "x");
  fs.writeFileSync(path.join(dir, "session.json"), JSON.stringify({ meta: { kind: "teach", dir, name: "CS229 / Week 03 / 01 - Functions", scriptPath: "", startedAt: n, files: {} }, events: [] }));
  sent.length = 0; setOnSend(undefined); fs.rmSync(uvLog, { force: true }); process.env.FAKE_UV = "exit 0";
  return dir;
}
const states = () => sent.filter((s) => s.channel === "teach:progress").map((s) => s.payload.state);
const failure = (p: Promise<any>) => p.then(() => "", (e: Error) => e.message);

async function main() {
  group("the clean-up runs, and reports");
  {
    const dir = session(); process.env.FAKE_UV = `echo '{"msg":"listening","p":0.5}'`;
    await call("teach:run", dir, "analyze");
    ok(fs.readFileSync(uvLog, "utf8").includes("teach_edit.py analyze " + dir), "analyze is handed the session");
    ok(sent.some((s) => s.payload.msg === "listening" && s.payload.p === 0.5), "the engine's progress reaches the window");
    ok(states().at(-1) === "done", "and it ends as done", states().join());
  }
  {
    const dir = session(); process.env.FAKE_UV = "echo 'no speech found' >&2; exit 1";
    ok((await failure(call("teach:run", dir, "analyze"))) === "no speech found", "a failure says why");
    ok(states().at(-1) === "failed", "and does not leave the window waiting", states().join());
    process.env.FAKE_UV = "exit 0";
    ok((await failure(call("teach:run", dir, "analyze"))) === "", "and the next run is allowed");
  }

  group("a render says so at once");
  {
    // uv and ffprobe take a while to say anything; until they did, Record and Make the video still looked available
    // and there was no Cancel
    const dir = session(), run = failure(call("teach:run", dir, "render"));
    ok(states().join() === "running", "the window hears about it before the engine does", states().join() || "nothing sent");
    ok((await run) === "" && states().at(-1) === "done", "and it still finishes");
  }

  group("a link in a lesson page does not replace Studio");
  {
    let navigate = (_e: any) => {}, popup = (_d: any): any => null, stayed = 0;
    openLinksOutside({ webContents: { on(ev: string, f: any) { if (ev === "will-navigate") navigate = f; }, setWindowOpenHandler(f: any) { popup = f; } } } as any);
    const click = (url: string) => navigate({ url, preventDefault() { stayed++; } });
    click("https://go.dev/doc/"); click("file:///etc/passwd");
    ok(stayed === 2, "the window stays where it is, whatever was clicked");
    ok(popup({ url: "https://pkg.go.dev/" }).action === "deny", "and a link that asks for a new window gets none");
    ok(opened.join() === "https://go.dev/doc/,https://pkg.go.dev/", "web links open in the browser, a local file does not", opened.join());
    // the window that shows the pages has to use it
    ok(/installContextMenu\(win\);\s*openLinksOutside\(win\);/.test(fs.readFileSync("src/main/index.ts", "utf8")), "Studio's window is covered");
  }

  group("looking for a VM never asks for a password");
  {
    // the status line looks every 5 s; qemu:///system answers a full connection with a password dialog each time
    const log = path.join(tmp, "virsh.log"); tool("virsh", `echo "$@" >> "${log}"\n`);
    ok(findVm() === null, "no VM is running");
    const asked = fs.readFileSync(log, "utf8");
    ok(asked.includes("qemu:///session") && !asked.includes("qemu:///system"), "and only the user's own libvirt was asked", asked);
  }

  group("the camera sits where the Record tab puts it");
  {
    const dev = DEFAULTS.dev.rect, at = (s: any) => { const r = camRect(s, dev); return [r.x, r.y, r.w, r.h].join(); };
    ok(at("br") === "1152,648,768,432", "bottom right is Dev's place", at("br"));
    ok(at("tl") === "0,0,768,432" && at("bl") === "0,648,768,432" && at("tr") === "1152,0,768,432", "the other corners mirror it");
    ok(at("full") === "0,0,1920,1080", "and full screen fills the picture");
    const dir = session(); await call("teach:run", dir, "render");
    const opts = JSON.parse(/--opts (\{.*\})/.exec(fs.readFileSync(uvLog, "utf8"))![1]);
    ok(opts.spot === "br" && opts.rects.br.w === 768 && opts.key?.color === DEFAULTS.capture.key.color, "the render is told the place and the green screen", JSON.stringify(opts));
  }

  group("the mic meter says what to do about the gain");
  {
    const lin = (db: number) => Math.pow(10, db / 20);
    // 10 s of speech peaking at `db`, with a pause every second over a -65 dB room
    const talk = (db: number) => Array.from({ length: 200 }, (_, i) => (i % 20 < 5 ? { at: i * 50, peak: lin(-55), rms: lin(-65) } : { at: i * 50, peak: lin(db - (i % 7)), rms: lin(db - 15) }));
    const say = (db: number) => micGain(talk(db), 9999);
    ok(say(0).state === "clip", "full scale is clipping");
    ok(say(-3).state === "hot" && say(-3).advice.includes("down about 6 dB"), "close to it is turned down", say(-3).advice);
    ok(say(-9).state === "good", "the target is left alone", say(-9).advice);
    ok(say(-24).state === "low" && say(-24).advice.includes("up about 15 dB"), "quiet is turned up", say(-24).advice);
    ok(micGain(talk(-9).filter((s) => s.peak < 0.01), 9999).state === "silent", "a quiet room is not a quiet voice");
    ok(micGain(Array.from({ length: 200 }, (_, i) => ({ at: i * 50, peak: lin(-20), rms: lin(-23) })), 9999).state === "silent", "nor is a steady hum");
    ok(micGain(talk(0), 30000).state === "silent", "and an old clip is forgotten after ten seconds");
  }

  group("the transcript");
  {
    const w = (t: string, s: number) => ({ w: t, s, e: s + 0.3 });
    const words = [w("Go", 1), w("is", 1.4), w("really", 1.8), w("fast.", 2.2), w("The", 5), w("loop", 5.4), w("runs", 5.8), w("The", 9), w("loop", 9.4), w("counts.", 9.8)];
    const redo: any = { id: 1, kind: "redo", from: 4.9, to: 8.8, on: true };
    const s = sections(words, [redo], 12);
    ok(s.map((x) => x.text).join("|") === "Go is really fast.|The loop counts.", "sentences, without the flub that has its own row", s.map((x) => x.text).join("|"));
    ok(s[0].from <= 1 && s[0].to > 2.5 && s[0].to <= 5 && s[1].to === 12, "each reaches to the next word", JSON.stringify(s));
    ok(!sections(words, [redo, { id: 2, kind: "manual", from: s[0].from, to: s[0].to, on: true }], 12)[0].in, "one taken out says so");
  }

  group("what he checks stays checked");
  {
    const dir = session(), f = path.join(dir, "edit.json");
    const words = ["One", "two", "three", "four.", "Five", "six", "seven", "eight."].map((t, i) => ({ w: t, s: i, e: i + 0.5 }));
    fs.writeFileSync(f, JSON.stringify({ duration: 9, micOffset: 0, words, edits: [{ id: 1, kind: "pause", from: 0, to: 0.5, on: true }] }));
    const said = (await call("teach:edits", dir)).said;
    await call("teach:keep", dir, said[1], false); await call("teach:toggle", dir, 1, false);
    let e = JSON.parse(fs.readFileSync(f, "utf8")).edits;
    ok(e.length === 2 && e[1].kind === "manual" && e[1].on && e[0].on === false, "both choices are in the file the render reads", JSON.stringify(e));
    await call("teach:run", dir, "all");
    ok(!fs.readFileSync(uvLog, "utf8").includes("analyze"), "making all videos does not look for the cuts again and lose them");
    e = JSON.parse(fs.readFileSync(f, "utf8")).edits; ok(e.length === 2 && e[0].on === false, "and they are still there afterwards");
    await call("teach:keep", dir, said[1], true);
    ok((await call("teach:edits", dir)).said[1].in, "putting it back works");
  }

  group("many videos, one after another");
  {
    fs.rmSync(rec, { recursive: true, force: true });
    const a = session(), b = session(), d = session();
    // the engine writes what it was asked for; b fails
    process.env.FAKE_UV = `case "$*" in *analyze*) echo '{"edits":[],"words":[]}' > "$6/edit.json";; *"${b}"*) echo broken >&2; exit 1;; *) : > "$7";; esac`;
    ok((await call("teach:runAll")) === 3, "three are waiting");
    while (await call("teach:progress")) await new Promise((r) => setTimeout(r, 30));
    const rows = await call("teach:sessions"), row = (x: string) => rows.find((r: any) => r.dir === x);
    ok(!!row(a).video && !!row(d).video, "a failure in the middle does not stop the rest", JSON.stringify(rows));
    ok(row(b).error === "broken" && !row(b).video, "and is shown on its own recording", row(b).error);
    ok(!row(a).stale, "a fresh video is up to date");
    const later = new Date(Date.now() + 5000); fs.utimesSync(path.join(a, "edit.json"), later, later);
    ok((await call("teach:sessions")).find((r: any) => r.dir === a).stale, "until its cuts are changed");
    process.env.FAKE_UV = "exec sleep 10";
    const one = failure(call("teach:run", a, "render")), two = failure(call("teach:run", d, "render"));
    await call("teach:cancel");
    ok((await one) === "cancelled" && (await two) === "cancelled" && !(await call("teach:progress")), "cancel empties the line");
  }

  group("recording comes first");
  {
    const dir = session(); process.env.FAKE_UV = "exec sleep 10";
    const run = failure(call("teach:run", dir, "analyze")); while (!exists(uvLog)) await new Promise((r) => setTimeout(r, 20));
    process.env.FAKE_UV = "exit 0"; const t0 = Date.now();
    await failure((async () => call("teach:start", path.join(tmp, "nope/Content.html")))());   // no recorder here, so it cannot start; the search for cuts must survive that
    const why = await Promise.race([run, new Promise<string>((r) => setTimeout(() => r("still waiting"), 8000))]);
    ok(why === "" && Date.now() - t0 < 8000 && fs.readFileSync(uvLog, "utf8").trim().split("\n").length === 2, "finding cuts gives way to a recording and starts over afterwards", why);
    process.env.FAKE_UV = "exec sleep 10"; fs.rmSync(uvLog, { force: true });
    const video = failure(call("teach:run", dir, "render")); while (!exists(uvLog)) await new Promise((r) => setTimeout(r, 20));
    ok(/being made/.test(await failure((async () => call("teach:start", "x"))())), "a video being made does not: it says to wait");
    await call("teach:cancel"); await video;
  }

  group("YouTube links find their lessons");
  {
    ok(youtubeIds("https://youtu.be/H92MLb6zf5E?si=x\nhttps://www.youtube.com/watch?v=0YttZ3rUsVE https://studio.youtube.com/video/8FpeJCJCIso/edit https://youtu.be/H92MLb6zf5E").join() === "H92MLb6zf5E,0YttZ3rUsVE,8FpeJCJCIso", "every kind of link, once each");
    const L = (base: string, hasVideo = false) => ({ base, lesson: base.split(" - ").slice(1).join(" - "), hasVideo });
    const all = [L("CS229 Intro - 02 - Install Go"), L("CS229 Week 03 - 01 - Functions"), L("CS235 Week 04 - 01 - Functions"), L("CS229 Week 08 - 01 - Interfaces")];
    ok(lessonFor("CS229 Week 03 01 Functions", all) === all[1], "by the file name, whatever happened to its dashes");
    ok(lessonFor("Dyn Web W08E01 Interfaces", all) === all[3], "or by a lesson name only one has");
    ok(!lessonFor("Functions", all) && !lessonFor("My cat", all), "but never by guessing");
    const page = path.join(tmp, "courses/CS229 - Web/Course/Intro/02 - Install Go/Content.html"); fs.mkdirSync(path.dirname(page), { recursive: true });
    fs.writeFileSync(page, '<p>Hi</p><iframe src="https://www.youtube.com/embed/PLACEHOLDER" title="x"></iframe>');
    await call("teach:link", page, "H92MLb6zf5E");
    ok(fs.readFileSync(page, "utf8") === '<p>Hi</p><iframe src="https://www.youtube.com/embed/H92MLb6zf5E" title="x"></iframe>', "the page gets the link and nothing else changes");
    ok((await failure((async () => call("teach:link", path.join(tmp, "config.json"), "H92MLb6zf5E"))())) !== "", "and only lesson pages can be written");
  }

  group("cancel");
  {
    const dir = session(); process.env.FAKE_UV = "exec sleep 10";
    const run = failure(call("teach:run", dir, "analyze"));
    const poll = setInterval(() => { if (exists(uvLog)) call("teach:cancel"); }, 20);
    const t0 = Date.now(), why = await run; clearInterval(poll);
    ok(why === "cancelled" && Date.now() - t0 < 5000, "cancel stops the engine", why);
  }
  {
    // the sound is cleaned before the engine starts. Cancel had nothing to kill then, and the engine started anyway;
    // on quit that left it running with no Studio to report to
    const dir = session();
    const run = failure(call("teach:run", dir, "analyze"));
    await call("teach:cancel");
    const why = await run;
    ok(why === "cancelled", "cancel during the sound clean-up is not forgotten", why || "it ran to the end");
    ok(!exists(uvLog), "and the engine never starts");
  }
}

main().catch((e) => { fail++; console.log(e); }).finally(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
