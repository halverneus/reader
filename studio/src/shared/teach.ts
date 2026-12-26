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
