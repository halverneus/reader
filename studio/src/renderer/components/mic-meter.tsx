// The microphone against a dB scale, with the zone loud speech should peak in and what to do about the gain.
import { MIC_FLOOR, TARGET, type MicGain } from "../../shared/mic";

const at = (db: number) => Math.min(100, Math.max(0, (1 - db / MIC_FLOOR) * 100)) + "%";
export function MicMeter({ gain }: { gain: MicGain }) {
  return (
    <div class={"mic-meter " + gain.state}>
      <div class="bar" title="Loudest moments should land in the green zone. The white line is the loudest of the last 10 seconds.">
        <div class="zone" style={{ left: at(TARGET.lo), width: `calc(${at(TARGET.hi)} - ${at(TARGET.lo)})` }} />
        <div class="over" style={{ left: at(TARGET.hi) }} />
        <div class="now" style={{ width: at(gain.now) }} />
        <div class="max" style={{ left: `min(${at(gain.max)}, calc(100% - 2px))` }} />
      </div>
      <div class="scale">{[-48, -36, -24, -12, -6].map((d) => <span style={{ left: at(d) }}>{d}</span>)}<span class="end">0 dB</span></div>
      <div class="advice"><span>{gain.advice}</span><span class="mono muted">{gain.max > -99 ? "peak " + gain.max.toFixed(0) + " dB" : "no sound"}</span></div>
    </div>
  );
}
