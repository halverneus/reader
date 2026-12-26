// Where the camera sits in a lesson recorded without a script. The Teach tab's preview and the finished video both ask here,
// so they cannot disagree; the corner's size and place are Dev's, the same as on the Record tab (config dev.rect).
export type Corner = "br" | "bl" | "tr" | "tl";
export type CamSpot = Corner | "full";
export interface Rect { x: number; y: number; w: number; h: number }
export const SPOTS: Record<CamSpot, string> = { full: "Full screen", br: "Bottom right", bl: "Bottom left", tr: "Top right", tl: "Top left" };

/** In 1920x1080 pixels. `dev` is the bottom right corner; the others mirror it. */
export function camRect(spot: CamSpot, dev: Rect): Rect {
  if (spot === "full") return { x: 0, y: 0, w: 1920, h: 1080 };
  return { ...dev, x: spot.endsWith("l") ? 1920 - dev.x - dev.w : dev.x, y: spot.startsWith("t") ? 1080 - dev.y - dev.h : dev.y };
}
export const startSpot = (t: { full?: boolean; corner?: Corner }): CamSpot => (t.full ? "full" : t.corner ?? "br");

// ── what was said, in pieces he can take out ────────────────────────────────
export interface Word { w: string; s: number; e: number }
export interface Edit { id: number; kind: "redo" | "pause" | "fast" | "manual"; from: number; to: number; on: boolean; speed?: number; text?: string; next?: string; note?: string }
/** A sentence or so. from/to is what goes when it is taken out: up to the next word, so its pause goes with it. */
export interface Said { from: number; to: number; text: string; in: boolean }

/** The transcript as sentences. Words inside a "redo that" cut belong to that cut and are not listed twice. */
export function sections(words: Word[], edits: Edit[], duration: number): Said[] {
  const redo = edits.filter((e) => e.kind === "redo"), gone = (w: Word) => redo.find((e) => w.s >= e.from && w.s < e.to);
  const out: Said[] = []; let a = -1;
  const close = (b: number) => {
    const before = a ? words[a].s - words[a - 1].e : words[a].s, next = words[b + 1];
    const from = words[a].s - Math.max(0, Math.min(before / 2, 0.1)), to = next ? next.s - Math.max(0, Math.min((next.s - words[b].e) / 2, 0.1)) : duration;
    const r = (x: number) => Math.round(x * 1000) / 1000, s = { from: r(from), to: r(to) };
    out.push({ ...s, text: words.slice(a, b + 1).map((w) => w.w).join(" "), in: !edits.some((e) => e.kind === "manual" && e.on && same(e, s)) }); a = -1;
  };
  words.forEach((w, i) => {
    if (gone(w)) return;
    if (a < 0) a = i;
    const next = words[i + 1], gap = next ? next.s - w.e : 9, n = i - a + 1;
    if (!next || gone(next) || gap >= 2.5 || (gap >= 0.8 && n >= 4) || (/[.?!]["']?$/.test(w.w) && n >= 4) || (n >= 20 && gap >= 0.25) || n >= 60) close(i);
  });
  return out;
}
export const same = (a: { from: number; to: number }, b: { from: number; to: number }) => Math.abs(a.from - b.from) < 0.01 && Math.abs(a.to - b.to) < 0.01;

// ── putting YouTube links on the lesson pages ───────────────────────────────
export function youtubeIds(text: string): string[] {
  return [...new Set([...text.matchAll(/(?:[?&]v=|youtu\.be\/|\/embed\/|\/shorts\/|\/live\/|studio\.youtube\.com\/video\/)([\w-]{11})(?![\w-])/g)].map((m) => m[1]))];
}
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** The lesson a video title belongs to: the file name Studio gave it, or else the only lesson still without a video whose name is in it. */
export function lessonFor<T extends { base: string; lesson: string; hasVideo: boolean }>(title: string, lessons: T[]): T | undefined {
  const t = plain(title), exact = lessons.filter((l) => t.includes(plain(l.base)));
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const named = lessons.filter((l) => { const n = plain(l.lesson.replace(/^\d+\s*-\s*/, "")); return !l.hasVideo && n.length >= 4 && t.includes(n); });
  return named.length === 1 ? named[0] : undefined;
}
