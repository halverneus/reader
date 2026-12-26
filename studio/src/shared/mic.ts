// Setting the microphone's gain: what the last ten seconds of levels say to do. All in dB below full scale (0 = clipping).
export interface MicSample { at: number; peak: number; rms: number }
export interface MicGain { now: number; max: number; state: "clip" | "hot" | "good" | "low" | "silent"; advice: string }
export const MIC_WINDOW = 10_000, MIC_FLOOR = -60, TARGET = { lo: -12, hi: -6 };
export const toDb = (x: number) => (x > 0 ? Math.max(-99, 20 * Math.log10(x)) : -99);

/** samples: linear peak and rms per 50 ms, oldest first. Loud moments should peak in TARGET: too low can still be raised
 *  afterwards, clipping cannot be repaired, so the room is left at the top. */
export function micGain(samples: MicSample[], now: number): MicGain {
  const h = samples.filter((s) => now - s.at < MIC_WINDOW);
  const cur = toDb(Math.max(0, ...h.filter((s) => now - s.at < 200).map((s) => s.peak))), max = toDb(Math.max(0, ...h.map((s) => s.peak)));
  const by = Math.max(1, Math.round(Math.abs(max - (TARGET.lo + TARGET.hi) / 2)));
  const out = (state: MicGain["state"], advice: string) => ({ now: cur, max, state, advice });
  if (max >= -0.1) return out("clip", "Clipping: turn the gain down until it stops, at least 9 dB.");
  // a steady hum is not a voice: speech rises well above the quietest tenth of the window
  const quiet = toDb(h.map((s) => s.rms).sort((a, b) => a - b)[Math.floor(h.length / 10)] ?? 0);
  if (max < -50 || max - quiet < 18) return out("silent", "Talk at your teaching volume for a few seconds to check the gain.");
  if (max > TARGET.hi) return out("hot", `Too close to clipping: turn the gain down about ${by} dB.`);
  if (max < TARGET.lo) return out("low", `Quiet: turn the gain up about ${by} dB.`);
  return out("good", "Good level. Leave the gain here.");
}
