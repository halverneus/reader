// One recording in the Teach tab: what was said, sentence by sentence, with the cuts in between and a small viewer to see them.
// Everywhere here a checked box means "in the video".
import { useEffect, useRef, useState } from "preact/hooks";
import { toast } from "../store";

export const call = (ch: string, ...a: any[]) => window.studio.invoke(ch, ...a);
export const fail = (e: any) => { const m = String(e?.message ?? e).replace(/^Error invoking remote method '[^']*': (Error: )?/, ""); if (m !== "cancelled") toast(m, "error"); };
export const mmss = (s: number) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
const url = (f: string) => "file://" + f.split("/").map(encodeURIComponent).join("/");
type Play = { from: number; to: number; skip: boolean; n: number };

export function Recording({ s, open, toggle, state, busy, refresh }: { s: any; open: boolean; toggle: () => void; state: string; busy: boolean; refresh: () => void }) {
  const [ed, setEd] = useState<any>(null);
  const [play, setPlay] = useState<Play | null>(null);
  const [at, setAt] = useState(-1);
  const [only, setOnly] = useState(false);
  const load = () => call("teach:edits", s.dir).then(setEd).catch(fail);
  useEffect(() => { if (open) load(); else { setPlay(null); setAt(-1); } }, [open, s.editedAt]);
  const run = (what: string) => call("teach:run", s.dir, what).catch(fail);
  const change = async (...a: any[]) => { try { await call(a[0], s.dir, ...a.slice(1)); } catch (e) { fail(e); } await load(); refresh(); };
  const watch = (from: number, to: number, skip = false) => setPlay({ from, to, skip, n: Math.random() });

  const out: any[] = ed ? [...ed.edits.filter((e: any) => e.on), ...ed.said.filter((x: any) => !x.in).map((x: any) => ({ ...x, kind: "manual" }))] : [];
  const gone = out.filter((e) => e.kind !== "fast");
  const rows: any[] = ed ? [...ed.edits, ...(only ? ed.said.filter((x: any) => !x.in) : ed.said)].sort((a, b) => a.from - b.from) : [];
  // overlapping cuts count once
  let end = 0, saved = 0;
  for (const e of [...gone].sort((a, b) => a.from - b.from)) { saved += Math.max(0, e.to - Math.max(end, e.from)); end = Math.max(end, e.to); }
  for (const e of out) if (e.kind === "fast") saved += (e.to - e.from) * (1 - 1 / e.speed);
  const status = state === "working" ? "working…" : state === "waiting" ? "in line" : s.error ? "failed" : s.stale ? "changed since the video" : s.video ? "video ready" : s.analyzed ? "ready to make" : mmss(s.seconds);

  return (
    <div class={"teach-take" + (open ? " open" : "")}>
      <div class="row head" onClick={toggle}><b>{s.name.split(" / ").slice(1).join(" / ")}</b><span style="flex:1" /><span class="muted" style={s.error && !state ? "color:var(--rose)" : ""}>{status}</span></div>
      {open && <div class="body">
        <div class="muted">{new Date(s.startedAt).toLocaleString()} · {mmss(s.seconds)}{ed && " → about " + mmss(ed.duration - saved)}</div>
        {s.lost && <div style="color:var(--rose)">Recording was interrupted: {s.lost}</div>}
        {s.error && !state && <div style="color:var(--rose)">{s.error}</div>}
        <div class="row" style="flex-wrap:wrap">
          {!ed && <button class="btn primary sm" disabled={!!state} onClick={() => run("analyze")}>Find the cuts</button>}
          {ed && <button class="btn primary sm" disabled={!!state} onClick={() => run("render")}>{s.video ? "Make the video again" : "Make the video"}</button>}
          {s.video && <button class="btn sm" onClick={() => call("shell:openPath", s.video)}>Watch</button>}
          {s.video && <button class="btn sm" onClick={() => call("teach:reveal", s.video)}>Show file</button>}
          <span style="flex:1" />
          <button class="btn sm" disabled={!!state} onClick={() => call("teach:trash", s.dir).then(refresh).catch(fail)} title="Moves the recording to the Trash. A finished video stays.">Trash</button>
        </div>
        {ed && !busy && <Viewer ed={ed} play={play} gone={gone} onTime={setAt} />}
        {ed && <div class="row"><span class="muted"><b>Checked = in the video.</b> Saved as you click.</span><span style="flex:1" /><label class="muted"><input type="checkbox" checked={only} onChange={(e: any) => setOnly(e.currentTarget.checked)} /> only cuts</label></div>}
        {ed && <div class="said-list">{rows.map((e) => {
          const cut = !!e.kind, isIn = cut ? !e.on || e.kind === "fast" : e.in;
          return <div class={"line " + (e.kind ?? "say") + (isIn ? "" : " out") + (at >= e.from && at < e.to ? " at" : "")} key={(e.kind ?? "s") + e.from}>
            <input type="checkbox" checked={e.kind === "fast" ? e.on : isIn} title={e.kind === "fast" ? "Checked: played fast. Unchecked: normal speed." : isIn ? "In the video. Uncheck to take it out." : "Not in the video. Check to put it back."}
              onChange={() => cut ? change("teach:toggle", e.id, !e.on) : change("teach:keep", { from: e.from, to: e.to, text: e.text }, !e.in)} />
            <button class="go" title={cut ? "Play what was recorded here, with a little before and after" : "Play this part"} onClick={() => cut ? watch(Math.max(0, e.from - 2.5), e.to + 2.5) : watch(e.from, e.to)}>▶ {mmss(e.from)}</button>
            <div>
              {!cut ? <span class="txt">{e.text}</span>
                : e.kind === "pause" ? <i>{(e.to - e.from).toFixed(1)} s of silence{e.on ? ", taken out" : ""}</i>
                : e.kind === "fast" ? <i>{(e.to - e.from).toFixed(0)} s without talking, screen changing: {e.on ? "played " + e.speed + "x" : "normal speed"}</i>
                : <><i>Flub:</i> <span class="txt">{e.text}</span> <span class="muted note">{e.note}</span></>}
              {cut && e.on && <button class="go" title="Play across it the way the video will" onClick={() => watch(Math.max(0, e.from - 2.5), e.to + 2.5, true)}>▶ as edited</button>}
            </div>
          </div>; })}</div>}
      </div>}
    </div>
  );
}

/** The raw recording, small. The sound is the clock and the pictures follow it. The green screen is an approximation (an SVG
 *  filter: a page may not read the pixels of a file:// video); the finished video uses the exact key. */
function Viewer({ ed, play, gone, onTime }: { ed: any; play: Play | null; gone: any[]; onTime: (t: number) => void }) {
  const a = useRef<HTMLAudioElement>(null), desk = useRef<HTMLVideoElement>(null), cam = useRef<HTMLVideoElement>(null);
  const stop = useRef(Infinity), skip = useRef(false), cuts = useRef(gone); cuts.current = gone;
  const [t, setT] = useState(0);
  const [on, setOn] = useState(false);
  const [edited, setEdited] = useState(true);
  const follow = (now: number, force = false) => {
    for (const [v, off] of [[desk.current, 0], [cam.current, ed.camOffset]] as const) {
      if (!v) continue;
      const want = Math.max(0, now + off);
      if (force || Math.abs(v.currentTime - want) > 0.2) { if (!v.seeking) v.currentTime = want; }
      if (a.current?.paused !== v.paused) a.current?.paused ? v.pause() : v.play().catch(() => {});
    }
  };
  const seek = (x: number) => { if (!a.current) return; a.current.currentTime = Math.max(0, x + ed.micOffset); setT(x); follow(x, true); };
  useEffect(() => { if (!play) return; stop.current = play.to; skip.current = play.skip; seek(play.from); a.current?.play().catch(fail); }, [play?.n]);
  useEffect(() => { if (!play) skip.current = edited; }, [edited]);
  useEffect(() => {
    if (!on) return;
    const i = setInterval(() => {
      const el = a.current; if (!el) return; let now = el.currentTime - ed.micOffset;
      if (skip.current) { const c = cuts.current.find((e) => now >= e.from && now < e.to); if (c) { seek(c.to); now = c.to; if (c.to >= ed.duration - 0.05) el.pause(); } }
      if (now >= stop.current) el.pause();
      setT(now); onTime(now); follow(now);
    }, 40);
    return () => clearInterval(i);
  }, [on]);
  const main = () => { const el = a.current; if (!el) return; if (!el.paused) return el.pause(); stop.current = Infinity; skip.current = edited; el.play().catch(fail); };
  const r = [...ed.moves].reverse().find((m: any) => t >= m.at)?.rect ?? ed.moves[0].rect, pc = (n: number, of: number) => (n / of) * 100 + "%";
  return (
    <div class="viewer">
      <svg width="0" height="0" style="position:absolute"><filter id="teach-green" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB"><feColorMatrix values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  3 -4 3 0 1.2" /></filter></svg>
      <div class="pic" onClick={main}>
        {ed.desktop && <video ref={desk} src={url(ed.desktop)} muted preload="auto" />}
        {ed.cam && <video ref={cam} src={url(ed.cam)} muted preload="auto" style={{ left: pc(r.x, 1920), top: pc(r.y, 1080), width: pc(r.w, 1920), height: pc(r.h, 1080), filter: ed.keyed ? "url(#teach-green)" : "" }} />}
      </div>
      <audio ref={a} src={url(ed.mic)} preload="auto" onPlay={() => { setOn(true); follow(a.current!.currentTime - ed.micOffset); }} onPause={() => { setOn(false); desk.current?.pause(); cam.current?.pause(); }} />
      <div class="row"><button class="btn sm" onClick={main}>{on ? "❚❚" : "▶"}</button><input type="range" min={0} max={ed.duration} step={0.1} value={t} onInput={(e: any) => { stop.current = Infinity; seek(+e.currentTarget.value); onTime(+e.currentTarget.value); }} /><span class="mono muted">{mmss(Math.max(0, t))}</span></div>
      <label class="muted"><input type="checkbox" checked={edited} onChange={(e: any) => { setEdited(e.currentTarget.checked); if (stop.current === Infinity) skip.current = e.currentTarget.checked; }} /> skip what is not in the video</label>
    </div>
  );
}
