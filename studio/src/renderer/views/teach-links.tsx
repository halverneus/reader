// After uploading: paste the YouTube links, and each goes onto its lesson page.
import { useState } from "preact/hooks";
import { toast } from "../store";
import { call, fail } from "./teach-recording";

export function YouTubeLinks({ lessons, linked }: { lessons: any[]; linked: () => void }) {
  const [text, setText] = useState("");
  const [found, setFound] = useState<any[] | null>(null);
  const [busy, setBusy] = useState(false);
  const look = async () => { setBusy(true); try { const f = await call("teach:lookUp", text); setFound(f); if (!f.length) toast("No YouTube links in there", "error"); } catch (e) { fail(e); } setBusy(false); };
  const ready = (found ?? []).filter((f) => f.page && !f.error);
  const twice = new Set(ready.map((f) => f.page)).size < ready.length;
  const put = async () => {
    let n = 0; for (const f of ready) try { await call("teach:link", f.page, f.id); n++; } catch (e) { fail(e); }
    if (n) { toast(n === 1 ? "1 lesson page has its video" : n + " lesson pages have their videos", "ok"); setText(""); setFound(null); linked(); }
  };
  const courses = [...new Set(lessons.map((l) => l.course))];
  return (
    <details class="teach-links"><summary>Put the videos on the lesson pages</summary>
      <p class="muted">Drag the video files onto YouTube Studio (up to 15 at once), set them to Unlisted, then paste their links here, all together if you like.</p>
      <div class="row"><button class="btn sm" onClick={() => call("teach:showVideos")}>Open the videos folder</button><button class="btn sm" onClick={() => call("teach:youtube")}>Open YouTube Studio</button></div>
      <textarea rows={3} value={text} placeholder="https://youtu.be/…" onInput={(e: any) => { setText(e.currentTarget.value); setFound(null); }} />
      {!found?.length && <button class="btn sm" disabled={busy || !text.trim()} onClick={look}>{busy ? "Asking YouTube…" : "Find their lessons"}</button>}
      {found?.map((f, i) => <div class="found" key={f.id}><b>{f.title || f.id}</b>{f.error ? <span style="color:var(--rose)">{f.error}</span> :
        <select value={f.page} onChange={(e: any) => setFound(found.map((x, k) => (k === i ? { ...x, page: e.currentTarget.value } : x)))}><option value="">Not matched: pick its lesson, or leave it out</option>{courses.map((c) => <optgroup label={c}>{lessons.filter((l) => l.course === c).map((l) => <option value={l.page}>{l.week} / {l.lesson}{l.hasVideo ? " (replaces its video)" : ""}</option>)}</optgroup>)}</select>}</div>)}
      {!!found?.length && <button class="btn primary sm" disabled={!ready.length || twice} onClick={put}>{twice ? "Two videos have the same lesson" : ready.length === 1 ? "Put 1 link on its page" : "Put " + ready.length + " links on their pages"}</button>}
    </details>
  );
}
