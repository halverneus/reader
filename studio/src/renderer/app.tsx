import { useEffect } from "preact/hooks";
import { setState, useStore, Tab } from "./store";
import { ScriptView } from "./views/script";
import { RecordView } from "./views/record";
import { RunView } from "./views/run";
import { PostView } from "./views/post";
import { SettingsView } from "./views/settings";
import { VoiceView } from "./views/voice";
import { GesturesView } from "./views/gestures";
import { TeachView } from "./views/teach";
import { loadScriptFile } from "./script-io";
import { startAutorun } from "./runner";

const TABS: { id: Tab; label: string; key: string }[] = [
  { id: "script", label: "Script", key: "1" },
  { id: "record", label: "Record", key: "2" },
  { id: "run", label: "Run", key: "3" },
  { id: "post", label: "Post", key: "4" },
  { id: "voice", label: "Voice", key: "5" },
  { id: "gestures", label: "Gestures", key: "6" },
  { id: "settings", label: "Settings", key: "7" },
  { id: "teach", label: "Teach", key: "8" },
];

export function App() {
  const s = useStore();
  useEffect(() => {
    (async () => {
      const config = await window.studio.invoke("config:get");
      setState({ config });
      const override = await window.studio.invoke("config:get:override").catch(() => null);
      if (override) await loadScriptFile(override); else if (config.lastScript) await loadScriptFile(config.lastScript);
      // `metrik-studio --autorun plan.json`: records a list of lessons with
      // nobody here. Shown on the Run tab so a passer-by can see what it is
      // doing (and stop it), but it does not wait to be told to start.
      const plan = await window.studio.invoke("autorun:plan").catch(() => null);
      if (plan) { setState({ tab: "run" }); startAutorun(plan); }
    })();
    const offPlay = window.studio.on("tts:play", (b64: string) => { new Audio("data:audio/wav;base64," + b64).play().catch(() => {}); });
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && /^[1-8]$/.test(e.key)) { e.preventDefault(); setState({ tab: TABS[+e.key - 1].id }); }
    };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); offPlay(); };
  }, []);
  return (
    <div class="shell">
      <nav class="topbar">
        <div class="brand"><img class="brand-mark" src="icon.png" alt="" /><span>Metrik Studio</span></div>
        <div class="tabs">
          {TABS.map((t) => <button key={t.id} class={"tab" + (s.tab === t.id ? " active" : "")} onClick={() => setState({ tab: t.id })}>{t.label}<kbd>⌃{t.key}</kbd></button>)}
        </div>
        <div class="topbar-right">
          {s.scriptPath && <span class="crumb" title={s.scriptPath}>{s.scriptPath.split("/").slice(-3, -1).join(" / ")}{s.dirty ? " •" : ""}</span>}
        </div>
      </nav>
      <main class="content">
        {s.tab === "script" && <ScriptView />}
        {s.tab === "record" && <RecordView />}
        {s.tab === "run" && <RunView />}
        {s.tab === "post" && <PostView />}
        {s.tab === "voice" && <VoiceView />}
        {s.tab === "gestures" && <GesturesView />}
        {s.tab === "settings" && <SettingsView />}
        {s.tab === "teach" && <TeachView />}
      </main>
      {s.toast && <div class={"toast " + s.toast.kind + (s.toast.sticky ? " sticky" : "")} onClick={() => s.toast?.sticky && setState({ toast: null })} title={s.toast.sticky ? "Click to dismiss" : undefined}>{s.toast.msg}</div>}
    </div>
  );
}
