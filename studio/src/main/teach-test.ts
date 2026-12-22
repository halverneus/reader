// Tests for the Teach tab's main-process side: `node dist/cli/teach-test.js`.
//
// The real IPC handlers run here against a stub electron (test/electron-stub.ts) and stand-ins for uv and ffmpeg, in a
// temporary home. Nothing touches a microphone, a camera, a screen or the real config.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerTeachIpc } from "./teach";
import { handlers, sent, setOnSend } from "../../test/electron-stub";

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
