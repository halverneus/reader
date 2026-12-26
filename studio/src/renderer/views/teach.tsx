// Teach: pick a lesson, record yourself teaching it from its page, then let the clean-up cut the flubs and the dead air.
import { useEffect, useRef, useState } from "preact/hooks";
import { setState, toast, useStore } from "../store";
import { KeyedMonitor } from "../components/sources";
import { camRect, SPOTS, startSpot, type CamSpot } from "../../shared/teach";

const call = (ch: string, ...a: any[]) => window.studio.invoke(ch, ...a);
const fail = (e: any) => toast(String(e?.message ?? e).replace(/^Error invoking remote method '[^']*': (Error: )?/, ""), "error");
const mmss = (s: number) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
const label = (l: any) => l.week + " / " + l.lesson;
const KIND: Record<string, string> = { redo: "Flub", pause: "Pause", fast: "Sped up" };

export function TeachView() {
  const { config } = useStore();
  const [lessons, setLessons] = useState<any[]>([]);
  const [sessions, setSessions] = useState<any[]>([]);
  const [course, setCourse] = useState(() => localStorage.getItem("teach.course") ?? "");
  const [page, setPage] = useState(() => localStorage.getItem("teach.page") ?? "");
  const [cap, setCap] = useState<any>({ sources: [] });
  const [rec, setRec] = useState<{ at: number; dir: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(0);
  const [bytes, setBytes] = useState({ n: 0, at: 0 });
  const [marks, setMarks] = useState(0);
  const [prog, setProg] = useState<any>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [devs, setDevs] = useState<any>({ cams: [], mics: [] });
  const [moved, setMoved] = useState<{ dir: string; spot: CamSpot } | null>(() => { try { return JSON.parse(localStorage.getItem("teach.spot") ?? "null"); } catch { return null; } });
  const t = config?.teach ?? {};
  // while recording, the camera is where this take last put it; the setting is only where the next take starts
  const spot: CamSpot = rec && moved?.dir === rec.dir ? moved.spot : startSpot(t), other: CamSpot = spot === "full" ? t.corner ?? "br" : "full";
  const place = (dir: string, to: CamSpot, at: number) => { call("session:event", { kind: "cam", to, t: at }); const m = { dir, spot: to }; localStorage.setItem("teach.spot", JSON.stringify(m)); setMoved(m); };

  const refresh = () => { call("teach:sessions").then(setSessions).catch(fail); call("teach:lessons").then(setLessons).catch(fail); };
  useEffect(() => {
    refresh(); call("capture:devices").then(setDevs).catch(() => {}); call("teach:progress").then((p) => p && setProg(p));
    call("session:current").then((m) => m?.kind === "teach" && (setRec({ at: m.startedAt, dir: m.dir }), setPage(m.scriptPath)));
    const offs = [window.studio.on("capture:status", setCap),
      window.studio.on("teach:progress", (p: any) => { setProg(p); if (p.state !== "running") refresh(); }),
      window.studio.on("capture:lost", (why: string) => toast("NOT RECORDING: " + why + ". Press Stop, then record again.", "error", true))];
    return () => offs.forEach((f) => f());
  }, []);
  useEffect(() => { localStorage.setItem("teach.course", course); localStorage.setItem("teach.page", page); }, [course, page]);
  // "is it recording?" is answered by the file growing, not by a red dot
  useEffect(() => {
    if (!rec) return; setBytes({ n: 0, at: Date.now() });
    const a = setInterval(() => setNow(Date.now()), 250);
    const b = setInterval(() => call("session:screenBytes").then((n) => setBytes((o) => (n > o.n ? { n, at: Date.now() } : o))), 1000);
    return () => { clearInterval(a); clearInterval(b); };
  }, [rec?.dir]);

  const courses = [...new Set(lessons.map((l) => l.course))];
  const cur = lessons.find((l) => l.page === page);
  const theCourse = cur?.course ?? (courses.includes(course) ? course : courses[0]);
  const mine = lessons.filter((l) => l.course === theCourse);
  const src = (id: string) => cap.sources?.find((s: any) => s.id === id) ?? {};
  const desk = src("desktop"), cam = src("cam"), mic = src("mic");
  const stalled = rec && now - bytes.at > 6000;
  const why = !cap.connected ? "the recorder is not running" : desk.status !== "live" ? "pick the window or screen to record" : mic.status !== "live" ? "the microphone is not working" : t.camera && cam.status !== "live" ? "the camera is not working (or switch it off below)" : !cur ? "pick a lesson" : "";

  const set = async (patch: any) => setState({ config: await call("config:set", patch) });
  const start = async () => {
    setBusy(true);
    try { const r = await call("teach:start", page); if (t.camera) place(r.dir, startSpot(t), r.startedAt); setMarks(0); setNow(Date.now()); setRec({ at: r.startedAt, dir: r.dir }); } catch (e) { fail(e); }
    setBusy(false);
  };
  const stop = async () => {
    if (!rec) return; setBusy(true); const dir = rec.dir;
    try { await call("session:stop"); setRec(null); refresh(); setOpen(dir); call("teach:run", dir, "analyze").catch(fail); } catch (e) { fail(e); }
    setBusy(false);
  };
  const mark = () => { call("session:event", { kind: "redo", t: Date.now() }); setMarks((n) => n + 1); };
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!rec || e.repeat || e.ctrlKey || e.metaKey || e.altKey || (e.target instanceof Element && e.target.closest("input,select,textarea"))) return;
      const key = e.key.toLowerCase();
      if (key === "r") { e.preventDefault(); mark(); } else if (key === "f" && t.camera) { e.preventDefault(); place(rec.dir, other, Date.now()); }
    };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [rec, other, t.camera]);

  return (
    <div class="teach">
      <section class="teach-page">
        <div class="teach-bar">
          <select value={theCourse} disabled={!!rec} onChange={(e: any) => { setCourse(e.currentTarget.value); setPage(lessons.find((l) => l.course === e.currentTarget.value && !l.hasVideo)?.page ?? ""); }}>{courses.map((c) => <option value={c}>{c}</option>)}</select>
          <select value={page} disabled={!!rec} style="flex:1;min-width:0" onChange={(e: any) => setPage(e.currentTarget.value)}>
            <option value="">Pick a lesson…</option>
            {[...new Set(mine.map((l) => l.week))].map((w) => <optgroup label={w}>{mine.filter((l) => l.week === w).map((l) => <option value={l.page}>{l.hasVideo ? "✓ " : l.recorded ? "● " : ""}{l.lesson}</option>)}</optgroup>)}
          </select>
          <span class="muted" title="Lessons whose page already has a video, or that are recorded here">{mine.filter((l) => l.hasVideo || l.recorded).length} of {mine.length} done</span>
        </div>
        <LessonPage page={page} />
      </section>
      <aside class="teach-side">
        <div class={"teach-rec" + (rec ? " on" : "")}>
          {rec ? <>
            <div class="row"><span class="rec-dot" /><span class="clock">{mmss(Math.max(0, (now - rec.at) / 1000))}</span><span style="flex:1" /><span class="muted mono" style={stalled ? "color:var(--rose);font-weight:700" : ""}>{stalled ? "NOTHING IS BEING SAVED" : (bytes.n / 1e6).toFixed(0) + " MB saved"}</span></div>
            <div class="row"><button class="btn" onClick={mark} title="Same as saying it out loud (R)">Redo that{marks ? " (" + marks + ")" : ""}</button><span style="flex:1" /><button class="btn primary" disabled={busy} onClick={stop}>■ Stop</button></div>
            {t.camera && <div class="row"><span class="muted">Camera: {SPOTS[spot].toLowerCase()}</span><span style="flex:1" /><button class="btn sm" onClick={() => place(rec.dir, other, Date.now())} title="The finished video switches at this moment (F)">Move to {SPOTS[other].toLowerCase()}</button></div>}
            <p class="muted">Flubbed it? Pause, say <b>“redo that”</b>, pause, and start the sentence again.</p>
          </> : <>
            <button class="btn rec big" disabled={busy || !!why || prog?.state === "running"} onClick={start}>● Record</button>
            {(why || prog?.state === "running") && <p class="muted">{prog?.state === "running" ? "Waiting for the clean-up to finish." : "Not yet: " + why + "."}</p>}
          </>}
        </div>
        <div class="teach-mon">
          {desk.thumb || (t.camera && cam.thumb) ? <KeyedMonitor desk={desk.thumb} cam={t.camera ? cam.thumb : undefined} keyCfg={config?.capture?.key && { ...config.capture.key, enabled: t.greenScreen !== false }} rect={config?.dev?.rect && camRect(spot, config.dev.rect)} /> : <div class="thumb">no screen</div>}
          <div class="meter" title="Microphone"><div class="fill" style={{ transform: "scaleX(" + (mic.level ?? 0) + ")" }} /><div class="peak" style={{ left: (mic.peak ?? 0) * 100 + "%" }} /></div>
          {mic.clip && <span style="color:var(--rose);font-size:12px">Too loud: the mic is clipping</span>}
          {cap.message && <span class="muted" style="font-size:12px">{cap.message}</span>}
        </div>
        <fieldset class="teach-opts" disabled={!!rec}>
          <label>Screen<button class={"btn sm" + (cap.needsPick ? " primary" : "")} onClick={() => call("capture:pick")}>{cap.needsPick ? "Pick window or screen" : "Change"}</button></label>
          <label>Mic<select value={config?.capture?.micDevice ?? ""} onChange={(e: any) => set({ capture: { micDevice: e.currentTarget.value } })}><option value="">System default</option>{devs.mics.map((m: any) => <option value={m.id}>{m.label}</option>)}</select></label>
          <label>Camera<select value={t.camera ? config?.capture?.camDevice : ""} onChange={(e: any) => set(e.currentTarget.value ? { teach: { camera: true }, capture: { camDevice: e.currentTarget.value } } : { teach: { camera: false } })}><option value="">No camera</option>{devs.cams.map((c: any) => <option value={c.id}>{c.label}</option>)}{t.camera && !devs.cams.some((c: any) => c.id === config?.capture?.camDevice) && <option value={config?.capture?.camDevice}>{config?.capture?.camDevice} (not connected)</option>}</select></label>
          {t.camera && <label title="Where the camera starts. While recording, a button (or F) moves it between full screen and the corner.">Position<select value={startSpot(t)} onChange={(e: any) => { const s = e.currentTarget.value; set({ teach: s === "full" ? { full: true } : { full: false, corner: s } }); }}>{Object.entries(SPOTS).map(([s, name]) => <option value={s}>{name}</option>)}</select></label>}
          {t.camera && t.full && <label title="Where the camera goes when you leave full screen">Then<select value={t.corner} onChange={(e: any) => set({ teach: { corner: e.currentTarget.value } })}>{Object.entries(SPOTS).filter(([s]) => s !== "full").map(([s, name]) => <option value={s}>{name}</option>)}</select></label>}
          {t.camera && <label>Backdrop<span><input type="checkbox" checked={t.greenScreen !== false} onChange={(e: any) => set({ teach: { greenScreen: e.currentTarget.checked } })} /> cut out the green screen</span></label>}
          <label>Music<span><input type="checkbox" checked={!!t.music} onChange={(e: any) => set({ teach: { music: e.currentTarget.checked } })} /> quiet background music</span></label>
        </fieldset>
        {prog && prog.state === "running" && <div class="teach-prog"><div class="row"><span>{prog.msg}</span><span style="flex:1" /><button class="btn sm" onClick={() => call("teach:cancel")}>Cancel</button></div><div class="bar"><i style={{ width: (prog.p ?? 0) * 100 + "%" }} /></div></div>}
        {prog && prog.state === "failed" && <div class="teach-prog" style="color:var(--rose)">{prog.msg}</div>}
        <h4>Recordings</h4>
        {!sessions.length && <p class="muted">Nothing yet. When you press Stop, the recording shows up here with its cuts listed.</p>}
        {sessions.map((s) => <Recording key={s.dir} s={s} open={open === s.dir} toggle={() => setOpen(open === s.dir ? null : s.dir)} working={prog?.state === "running"} stamp={prog?.state + (prog?.dir ?? "")} refresh={refresh} />)}
      </aside>
    </div>
  );
}

function LessonPage({ page }: { page: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const root = el.shadowRoot ?? el.attachShadow({ mode: "open" });
    root.innerHTML = ""; el.scrollTop = 0; if (!page) return;
    let live = true;
    call("teach:page", page).then((html: string) => {
      if (!live) return;
      const doc = new DOMParser().parseFromString(html, "text/html");
      doc.querySelectorAll("script,iframe,link,object,embed").forEach((n) => n.remove());
      root.append(...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)));
    }).catch(fail);
    return () => { live = false; };
  }, [page]);
  return <div class="teach-doc" ref={ref} />;
}

function Recording({ s, open, toggle, working, stamp, refresh }: { s: any; open: boolean; toggle: () => void; working: boolean; stamp: string; refresh: () => void }) {
  const [ed, setEd] = useState<any>(null);
  const audio = useRef<HTMLAudioElement>(null); const jump = useRef<any>(null);
  useEffect(() => { if (open) call("teach:edits", s.dir).then(setEd).catch(fail); }, [open, stamp]);
  const play = (e: any, cut: boolean) => {
    const a = audio.current; if (!a) return; const o = ed.micOffset;
    jump.current = { from: cut ? e.from + o : null, to: e.to + o, end: e.to + o + 2.5 };
    a.currentTime = Math.max(0, e.from + o - 2.5); a.play().catch(fail);
  };
  const tick = () => { const a = audio.current, j = jump.current; if (!a || !j) return; if (j.from != null && a.currentTime >= j.from && a.currentTime < j.to) a.currentTime = j.to; else if (a.currentTime >= j.end) a.pause(); };
  useEffect(() => { if (!open) return; const i = setInterval(tick, 20); return () => clearInterval(i); }, [open]);
  const flip = async (e: any) => {
    const on = !e.on;
    try { await call("teach:toggle", s.dir, e.id, on); } catch (err) { fail(err); return; }
    setEd((o: any) => ({ ...o, edits: o.edits.map((x: any) => (x.id === e.id ? { ...x, on } : x)) }));
  };
  const saved = ed ? ed.edits.filter((e: any) => e.on).reduce((n: number, e: any) => n + (e.to - e.from) * (e.kind === "fast" ? 1 - 1 / e.speed : 1), 0) : 0;
  const order = ed ? [...ed.edits.filter((e: any) => e.kind === "redo"), ...ed.edits.filter((e: any) => e.kind !== "redo")] : [];
  return (
    <div class={"teach-take" + (open ? " open" : "")}>
      <div class="row head" onClick={toggle}><b>{s.name.split(" / ").slice(1).join(" / ")}</b><span style="flex:1" /><span class="muted">{s.video ? "video ready" : s.analyzed ? "check the cuts" : mmss(s.seconds)}</span></div>
      {open && <div class="body">
        <div class="muted">{new Date(s.startedAt).toLocaleString()} · {mmss(s.seconds)}{ed && " → about " + mmss(ed.duration - saved)}</div>
        {s.lost && <div style="color:var(--rose)">Recording was interrupted: {s.lost}</div>}
        <div class="row" style="flex-wrap:wrap">
          {!ed && <button class="btn primary sm" disabled={working} onClick={() => call("teach:run", s.dir, "analyze").catch(fail)}>Find the cuts</button>}
          {ed && <button class="btn primary sm" disabled={working} onClick={() => call("teach:run", s.dir, "render").catch(fail)}>{s.video ? "Make the video again" : "Make the video"}</button>}
          {s.video && <button class="btn sm" onClick={() => call("shell:openPath", s.video)}>Watch</button>}
          {s.video && <button class="btn sm" onClick={() => call("teach:reveal", s.video)}>Show file</button>}
          <span style="flex:1" />
          <button class="btn sm" disabled={working} onClick={() => call("teach:trash", s.dir).then(refresh).catch(fail)} title="Moves the recording to the Trash. A finished video stays.">Trash</button>
        </div>
        {ed && <audio ref={audio} src={"file://" + ed.mic.split("/").map(encodeURIComponent).join("/")} preload="metadata" />}
        {order.map((e: any) => <div class={"cut " + e.kind + (e.on ? "" : " off")} key={e.id}>
          <label><input type="checkbox" checked={e.on} onChange={() => flip(e)} /> <b>{KIND[e.kind]}</b> <span class="mono muted">{mmss(e.from)} · {(e.to - e.from).toFixed(1)} s</span></label>
          {e.text && <div class="said"><s>{e.text}</s> {e.next && <span>{e.next}…</span>}</div>}
          {(e.kind === "redo" || e.kind === "fast") && <div class="muted note">{e.note}</div>}
          {e.kind === "redo" && <div class="row"><button class="btn sm" onClick={() => play(e, true)}>▶ With the cut</button><button class="btn sm" onClick={() => play(e, false)}>▶ Original</button></div>}
        </div>)}
        {ed && !order.length && <p class="muted">No flubs and no long pauses found.</p>}
      </div>}
    </div>
  );
}
