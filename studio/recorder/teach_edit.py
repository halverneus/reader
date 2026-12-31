#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["faster-whisper==1.2.1", "numpy>=1.26"]
# ///
"""Clean-up for a lesson taught without a script (the Teach tab).

  teach_edit.py analyze SESSION_DIR [--opts JSON]   writes edit.json: a list of proposed edits, nothing is cut yet
  teach_edit.py render  SESSION_DIR OUT.mp4 [--opts JSON]   applies the edits that are switched on; writes OUT.srt too

The recordings are never modified. Every time in edit.json is in seconds of the SCREEN recording; the camera and the mic
are lined up with meta.camOffset / meta.micOffset (source position = t + offset), like the rest of post.

What it proposes:
  redo    "redo that": everything from where the flubbed sentence began up to the retake
  pause   a silence with a still screen, shortened
  fast    a silence while the screen is changing (typing, a build): kept, but played fast
"""
import difflib, json, os, re, signal, subprocess, sys, time

import numpy as np

SR, FPS = 16000, 30
# the opening of the full productions (shared/timeline.ts, kdenlive.ts): the picture starts under the thumbnail at 1.0 s, the
# thumbnail is solid to 1.067 s and gone at 1.567 s, and the first word is at 2.067 s
THUMB_AT, THUMB_FADE_AFTER, THUMB_FADE, THUMB_LEAD = 1.0, 0.067, 0.5, 1.067
OPTS = {"pause": 1.2, "keep": 0.3, "fastMin": 3.0, "model": "small.en", "music": "", "musicLufs": -38.0, "voiceLufs": -15.0,
        "thumbnail": "", "camera": True, "spot": "br", "key": None,
        "rects": {"full": {"x": 0, "y": 0, "w": 1920, "h": 1080}, "br": {"x": 1152, "y": 648, "w": 768, "h": 432}}}


def say(msg, p=None):
    print(json.dumps({"msg": msg, **({"p": round(p, 3)} if p is not None else {})}), flush=True)


def ff():
    """ffmpeg to use and its H.264 arguments: NVENC when this build has it and it really works."""
    for exe in ("/usr/bin/ffmpeg", "ffmpeg"):
        try:
            r = subprocess.run([exe, "-v", "error", "-f", "lavfi", "-i", "color=s=640x360:r=30:d=0.3", "-c:v", "h264_nvenc", "-f", "null", "-"], capture_output=True, timeout=20)
            if r.returncode == 0: return exe, ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "0", "-maxrate", "20M", "-bufsize", "40M", "-g", "60"]
        except (OSError, subprocess.TimeoutExpired): pass
    return "ffmpeg", ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", "60"]


def duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], capture_output=True, text=True)
    try: return float(r.stdout.strip())
    except ValueError: raise SystemExit(f"{os.path.basename(path)} has no duration: the recording was not closed properly")


def load_session(d):
    s = json.load(open(os.path.join(d, "session.json")))
    m = s["meta"]; f = m.get("files") or {}
    get = lambda k, n: next((p for p in (f.get(k), os.path.join(d, n)) if p and os.path.exists(p) and os.path.getsize(p) > 0), None)
    desk, cam, mic = get("desktop", "desktop.mkv"), get("cam", "cam.mkv"), get("mic", "mic.flac")
    if not desk: raise SystemExit("this session has no screen recording")
    if not mic: raise SystemExit("this session has no microphone recording")
    clean = os.path.join(d, "mic-clean.flac")
    return {"dir": d, "meta": m, "events": s.get("events") or [], "desk": desk, "cam": cam, "mic": clean if os.path.exists(clean) else mic,
            "camOff": float(m.get("camOffset") or 0), "micOff": float(m.get("micOffset") or 0), "dur": duration(desk)}


def audio(s, rate):
    """The mic as mono float32 on the screen's timeline, exactly as long as the screen recording."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", s["mic"], "-ac", "1", "-ar", str(rate), "-f", "f32le", "-"], capture_output=True, check=True).stdout
    a = np.frombuffer(raw, np.float32); n = int(round(s["dur"] * rate)); off = int(round(s["micOff"] * rate))
    out = np.zeros(n, np.float32)
    src0, dst0 = max(0, off), max(0, -off)
    k = min(len(a) - src0, n - dst0)
    if k > 0: out[dst0:dst0 + k] = a[src0:src0 + k]
    return out


# ── listening ────────────────────────────────────────────────────────────────
def speech_spans(a):
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    o = VadOptions(threshold=0.4, min_speech_duration_ms=120, min_silence_duration_ms=250, speech_pad_ms=80)
    return [(t["start"] / SR, t["end"] / SR) for t in get_speech_timestamps(a, o)]


def transcribe(a, spans, opts):
    """Words with times. Each stretch between pauses is transcribed on its own: given a flub and its retake together, Whisper
    tidies the repetition away, and the repetition is precisely what we are looking for."""
    from faster_whisper import WhisperModel
    kw = dict(device="cpu", compute_type="int8", cpu_threads=max(4, (os.cpu_count() or 8) // 2))
    try: model = WhisperModel(opts["model"], local_files_only=True, **kw)
    except Exception:
        say(f"downloading the speech model ({opts['model']}), one time only"); model = WhisperModel(opts["model"], **kw)
    chunks = []
    for s, e in spans:   # only split where there is a real pause; a comma is not one
        if chunks and s - chunks[-1][1] < 0.45 and e - chunks[-1][0] < 28: chunks[-1][1] = e
        else: chunks.append([s, e])
    words, total = [], len(a) / SR
    for i, (s, e) in enumerate(chunks):
        s0 = max(0.0, s - 0.15); clip = a[int(s0 * SR):int((e + 0.2) * SR)]
        segs, _ = model.transcribe(clip, language="en", word_timestamps=True, condition_on_previous_text=False, vad_filter=False, beam_size=5,
                                   hotwords="redo that", no_speech_threshold=0.8)
        for g in segs:
            # a clip ending in near-silence makes Whisper invent a sentence there ("I'm going to start with the redo that"), and
            # that cut real video. It has no sound to place the words on, so most of them last no time at all
            if len(g.words or []) >= 3 and 2 * sum(float(w.end - w.start) <= 0.02 for w in g.words) >= len(g.words): continue
            for w in g.words or []:
                t, x, y = w.word.strip(), float(w.start), float(w.end)   # numpy numbers: comparing them gives bools JSON cannot write
                if t: words.append({"w": t, "s": round(max(s, s0 + x), 3), "e": round(min(e + 0.1, s0 + y), 3), "u": i})
        if i % 5 == 0: say(f"listening {e / 60:.1f} of {total / 60:.1f} min", 0.15 + 0.75 * e / total)
    return words


norm = lambda w: re.sub(r"[^a-z0-9']", "", w.lower())


def find_redos(words, marks, spans):
    """Cut [from, to) for every "redo that" and every press of the Redo button."""
    N = [norm(w["w"]) for w in words]
    cues = []   # (first word of the cue, first word after it, sure, why)
    for i, n in enumerate(N):
        for k, hit in ((1, n in ("redothat",)), (2, n == "redo" and N[i + 1:i + 2] == ["that"]), (3, n == "re" and N[i + 1:i + 3] == ["do", "that"])):
            if not hit: continue
            j = i + k
            before = words[i]["s"] - words[i - 1]["e"] if i else 9
            after = words[j]["s"] - words[j - 1]["e"] if j < len(words) else 9
            cues.append((i, j, before >= 0.3 and after >= 0.3, "said"))
        # on its own between two pauses, these are nearly always a misheard "redo that"
        if n in ("we", "read", "reed", "redo", "redu") and (i == 0 or words[i - 1]["u"] != words[i]["u"]):
            same = [m for m in range(i, min(i + 4, len(words))) if words[m]["u"] == words[i]["u"]]
            txt = " ".join(N[m] for m in same)
            last = same[-1] + 1
            if txt in ("we do that", "read do that", "reed do that", "read that", "redo it", "redo", "redo this", "redu that") and (last >= len(words) or words[last]["u"] != words[i]["u"]):
                cues.append((i, last, False, f'heard "{txt}"'))

    def opening(i, j, floor):
        """Where did the sentence he is repeating begin? Look for the retake's opening words (from j) just before the cue (i)."""
        take = N[j:j + 6]; best, horizon = None, words[min(i, len(words) - 1)]["s"] - 45
        def score(p):
            got = N[p:min(p + len(take), i)]
            if not got or not take or got[0] != take[0] and difflib.SequenceMatcher(None, got[0], take[0]).ratio() < 0.75: return 0
            return difflib.SequenceMatcher(None, got, take[:len(got)] if len(got) < len(take) else take, autojunk=False).ratio() * min(1, len(got) / 3)
        p = i - 1
        while p >= floor and words[p]["s"] > horizon:
            if score(p) >= 0.6 and (best is None or words[best]["s"] - words[p]["s"] < 6): best = p
            p -= 1
        return best

    for t in marks:
        # the button gets pressed mid-word as often as not, so the first word after the press can still be the flub
        first = next((k for k, w in enumerate(words) if w["s"] >= t - 0.1), len(words))
        near = [k for k in range(first, len(words)) if words[k]["s"] < t + 4]
        j = next((k for k in near if opening(k, k, 0) is not None), None)
        if j is None: j = next((k for k in near if k == 0 or words[k]["s"] - words[k - 1]["e"] >= 0.35), first)
        # pressed and said: one redo. Two cues here would cut up to "redo that" and leave the words themselves in the video
        both = next((n for n, c in enumerate(cues) if c[0] <= j < c[1]), None)
        if both is None: cues.append((j, j, True, "Redo button"))
        else: cues[both] = (*cues[both][:2], True, cues[both][3])   # and the press settles whether he meant it
    out, floor = [], 0
    for i, j, sure, why in sorted(set(cues)):
        if i < floor or (i == j == floor and out): continue   # the second one is a press that goes with a spoken "redo that"
        if j >= len(words):
            out.append({"i": max(floor, i - 1), "j": j, "from": words[i]["s"] if i < len(words) else None, "to": None, "on": False, "note": f"{why}, but nothing was said after it"}); continue
        best = opening(i, j, floor)
        if best is not None:
            # a lone match far back, across several sentences, is a coincidence more often than a retake
            far = words[i - 1]["e"] - words[best]["s"] > 25 if i else False
            note = f"{why}; the retake repeats the same opening" + (", but it is a long cut" if far else "")
            out.append({"i": best, "j": j, "from": words[best]["s"], "to": words[j]["s"], "on": (sure or why == "said") and not far, "note": note})
        else:
            q = i - 1   # no repeat found: go back to the last pause or sentence end
            while q > floor and words[q]["s"] - words[q - 1]["e"] < 0.35 and not re.search(r"[.?!]$", words[q - 1]["w"]): q -= 1
            q = max(floor, q)
            out.append({"i": q, "j": j, "from": words[q]["s"], "to": words[j]["s"], "on": sure and q < j, "note": f"{why}; the retake starts differently, so check where this cut begins"})
        floor = j
    return [c for c in out if c["from"] is not None]


def redo_span(c, words, spans, dur):
    """Seconds to cut for one find_redos() entry. Leaves a natural breath: the end of the last good sentence, a short gap,
    then the retake."""
    if c["to"] is None: return c["from"], min(dur, c["from"] + 1)
    quiet = max([e for _, e in spans if e <= c["from"] + 0.12], default=0.0) + 0.2
    # said in one breath with the sentence before, there is no pause to start in: stay clear of that sentence's last word
    said = words[c["i"] - 1]["e"] if c["i"] else 0.0
    a0 = min(c["from"], max(quiet, said, c["from"] - 0.4))
    return a0, max(a0, c["to"] - 0.2)


def motion(s):
    """Seconds (quarter-second steps) in which something on the screen changed."""
    W, H, R = 480, 270, 4
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-i", s["desk"], "-vf", f"fps={R},scale={W}:{H}:flags=area,format=gray", "-f", "rawvideo", "-"], stdout=subprocess.PIPE)
    prev, out = None, []
    while True:
        b = p.stdout.read(W * H)
        if len(b) < W * H: break
        f = np.frombuffer(b, np.uint8).astype(np.int16)
        out.append(0 if prev is None else int((np.abs(f - prev) > 14).sum())); prev = f
    # half a scan looks like a still screen, and typing on a still screen is cut instead of played fast
    if p.wait() or not out: raise SystemExit("could not read the screen recording to the end")
    return np.array(out), R


def analyze(d, opts):
    s = load_session(d); t0 = time.time()
    say("loading the recording", 0.02)
    a = audio(s, SR)
    if np.abs(a).max() < 1e-3: raise SystemExit("the microphone recording is silent")
    spans = speech_spans(a)
    if not spans: raise SystemExit("no speech found in the microphone recording")
    say("listening", 0.15)
    words = transcribe(a, spans, opts)
    base = s["meta"].get("recordStart") or s["meta"].get("startedAt") or 0
    marks = [(e["t"] - base) / 1000 for e in s["events"] if e.get("kind") == "redo"]
    edits = []
    for c in find_redos(words, marks, spans):
        a0, b0 = redo_span(c, words, spans, s["dur"])
        edits.append({"kind": "redo", "from": a0, "to": b0, "on": c["on"], "note": c["note"],
                      "text": " ".join(w["w"] for w in words[c["i"]:c["j"]]), "next": " ".join(w["w"] for w in words[c["j"]:c["j"] + 8])})
    say("watching the screen", 0.92)
    mv, R = motion(s)
    inside = lambda x, y: any(e["kind"] == "redo" and e["on"] and e["from"] <= x and y <= e["to"] + 0.25 for e in edits)
    gaps, at = [], 0.0
    for x, y in spans + [(s["dur"], s["dur"])]:
        if y > at: gaps.append((at, x)); at = y
    for x, y in gaps:
        if y - x < opts["pause"] or inside(x, y): continue
        k = opts["keep"]; a0 = 0.0 if x <= 0 else x + k; b0 = s["dur"] if y >= s["dur"] else y - k
        if b0 - a0 < 0.2: continue
        act = mv[int(a0 * R) + 1:int(b0 * R) + 1]; busy = int((act >= 6).sum()) / R
        mid = x > 0 and y < s["dur"]
        if mid and busy >= 1.0 and b0 - a0 >= opts["fastMin"]:
            step = int(min(24, max(4, np.ceil((b0 - a0) / 8))))
            edits.append({"kind": "fast", "from": a0, "to": b0, "speed": step, "on": True, "note": f"the screen is changing: played {step}x", "text": "", "next": ""})
        elif mid and busy >= 1.0: continue
        else: edits.append({"kind": "pause", "from": a0, "to": b0, "on": True, "note": "silence" if mid else "silence at the start" if x <= 0 else "silence at the end", "text": "", "next": ""})
    edits.sort(key=lambda e: e["from"])
    for i, e in enumerate(edits): e["id"] = i + 1; e["from"] = round(e["from"], 3); e["to"] = round(e["to"], 3)
    out = {"version": 1, "duration": s["dur"], "edits": edits, "words": words, "micOffset": s["micOff"]}
    tmp = os.path.join(d, "edit.json.tmp"); json.dump(out, open(tmp, "w"), indent=1); os.replace(tmp, os.path.join(d, "edit.json"))
    say(f"done in {time.time() - t0:.0f} s: {sum(e['kind'] == 'redo' for e in edits)} redo, {sum(e['kind'] == 'pause' for e in edits)} pause, {sum(e['kind'] == 'fast' for e in edits)} fast", 1)


# ── cutting ──────────────────────────────────────────────────────────────────
def pieces(dur, edits):
    """What to play: [first frame, end frame, step], in 30 fps frames of the screen recording. Audio is cut on the same frame
    boundaries, so sound and picture cannot drift however many cuts there are."""
    n = int(dur * FPS); step = np.ones(n, np.int32)
    for e in edits:
        if e["on"] and e["kind"] == "fast": step[max(0, round(e["from"] * FPS)):round(e["to"] * FPS)] = int(e["speed"])
    for e in edits:
        if e["on"] and e["kind"] != "fast": step[max(0, round(e["from"] * FPS)):round(e["to"] * FPS)] = 0
    out, i = [], 0
    while i < n:
        j = i
        while j < n and step[j] == step[i]: j += 1
        if step[i]: out.append((i, j, int(step[i])))
        i = j
    return out


length = lambda p: (p[1] - p[0] + p[2] - 1) // p[2]


def select_expr(ps):
    """The frames to keep, for ffmpeg's select. Added up in halves: ffmpeg nests a+b+c+… one level per term and gives up at
    about 100 ("Cannot allocate memory"), which is fewer cuts than an ordinary lesson has."""
    return add_up([f"between(n\\,{a}\\,{b - 1})" + (f"*not(mod(n-{a}\\,{st}))" if st > 1 else "") for a, b, st in ps])


def add_up(terms):
    while len(terms) > 1: terms = [f"({'+'.join(terms[i:i + 2])})" for i in range(0, len(terms), 2)]
    return terms[0]


def to_output(ps):
    starts, t = [], 0
    for p in ps: starts.append(t); t += length(p)
    def f(sec):
        fr = sec * FPS
        for p, o in zip(ps, starts):
            if p[0] <= fr < p[1]: return (o + (fr - p[0]) / p[2]) / FPS
        return None
    return f, t / FPS


def opening(edits, words, dur, keep):
    """(edits, frames of thumbnail before the picture starts) so that the first word waits for the thumbnail to be gone. Uses the
    silence before the first word when there is enough of it, and holds the thumbnail longer when there is not."""
    edits = [dict(e) for e in edits]
    for e in edits:
        if e["on"] and e["kind"] == "pause" and e["from"] <= 0: e["to"] = max(0.0, e["to"] - (THUMB_LEAD - keep))
    at, _ = to_output(pieces(dur, edits)); first = next((t for t in (at(w["s"]) for w in words) if t is not None), THUMB_LEAD)
    return edits, round((THUMB_AT + max(0.0, THUMB_LEAD - first)) * FPS)


def captions(words, ps, path, delay=0.0):
    at0, total = to_output(ps); total += delay; cues, cur = [], None
    def at(sec): t = at0(sec); return None if t is None else t + delay
    for w in words:
        a, b = at(w["s"] + 0.02), at(max(w["s"] + 0.03, w["e"] - 0.02))
        if a is None: continue
        if b is None or b < a: b = a + 0.2
        if cur and (a - cur["e"] > 0.8 or len(cur["t"]) + len(w["w"]) + 1 > 80 or b - cur["s"] > 6 or (re.search(r"[.?!]$", cur["t"]) and len(cur["t"]) > 30)): cues.append(cur); cur = None
        if cur is None: cur = {"s": a, "e": b, "t": w["w"]}
        else: cur["t"] += " " + w["w"]; cur["e"] = b
    if cur: cues.append(cur)
    def ts(x):
        ms = round(x * 1000)   # round first, then split: 1.9996 s is 2,000 and not 1,000
        return "%02d:%02d:%02d,%03d" % (ms // 3600000, ms // 60000 % 60, ms // 1000 % 60, ms % 1000)
    def wrap(t):
        if len(t) <= 42: return t
        sp = [m.start() for m in re.finditer(" ", t)]
        if not sp: return t
        k = min(sp, key=lambda i: abs(i - len(t) / 2)); return t[:k] + "\n" + t[k + 1:]
    with open(path, "w") as f:
        for i, c in enumerate(cues):
            e = min(max(c["e"] + 0.25, c["s"] + 0.9), cues[i + 1]["s"] - 0.02 if i + 1 < len(cues) else total)
            f.write(f"{i + 1}\n{ts(c['s'])} --> {ts(max(e, c['s'] + 0.1))}\n{wrap(c['t'])}\n\n")
    return len(cues)


def lufs(path):
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-af", "ebur128", "-f", "null", "-"], capture_output=True, text=True)
    m = re.findall(r"I:\s+(-?[\d.]+) LUFS", r.stderr)
    return float(m[-1]) if m and float(m[-1]) > -69 else None


# ── the camera ───────────────────────────────────────────────────────────────
def camera_spots(events, base, opts, dur):
    """{spot: [(first frame, end frame), ...]}. A take whose camera was moved follows the moves; otherwise it stands where the
    setting says now, so a corner can still be changed after recording."""
    evs = sorted((e for e in events if e.get("kind") == "cam" and e.get("to") in opts["rects"]), key=lambda e: e["t"])
    n = int(dur * FPS); out = {}
    if len(evs) < 2: return {opts["spot"]: [(0, n)]}
    at = [0] + [min(n, max(0, round((e["t"] - base) / 1000 * FPS))) for e in evs[1:]] + [n]
    for e, a, b in zip(evs, at, at[1:]):
        if b > a: out.setdefault(e["to"], []).append((a, b))
    return out


def chroma_key(r, g, b, k):
    """The Studio preview's green screen (chromaKey in sources.tsx), for one color, 0..1: (alpha, green without its spill)."""
    h = int(k["color"].lstrip("#"), 16); kr, kg, kb = (h >> 16 & 255) / 255, (h >> 8 & 255) / 255, (h & 255) / 255
    cbcr = lambda r, g, b: (-0.1146 * r - 0.3854 * g + 0.5 * b, 0.5 * r - 0.4542 * g - 0.0458 * b)
    (cb, cr), (kcb, kcr) = cbcr(r, g, b), cbcr(kr, kg, kb)
    a = min(1.0, max(0.0, (((cb - kcb) ** 2 + (cr - kcr) ** 2) ** 0.5 - k["similarity"]) / max(1e-3, k["smoothness"])))
    a = a * a * (3 - 2 * a); m = max(r, b)
    return a, m + (g - m) * (1 - k.get("spill", 0.5)) if a > 0 and g > m else g


def write_luts(k, alpha, color, n=65):
    """The key as two lookup tables for ffmpeg's lut3d. ffmpeg's own chromakey measures the distance differently, and what was
    cut out in the preview has to be what is cut out in the video."""
    with open(alpha, "w") as fa, open(color, "w") as fc:
        for f in (fa, fc): f.write(f"LUT_3D_SIZE {n}\n")
        for bi in range(n):
            for gi in range(n):
                for ri in range(n):
                    r, g, b = ri / (n - 1), gi / (n - 1), bi / (n - 1); a, g2 = chroma_key(r, g, b, k)
                    fa.write(f"{a:.5f} {a:.5f} {a:.5f}\n"); fc.write(f"{r:.5f} {g2:.5f} {b:.5f}\n")


def color_matrix(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_space", "-of", "csv=p=0", path], capture_output=True, text=True)
    return "bt601" if r.stdout.strip() in ("smpte170m", "bt470bg") else "bt709"


def camera_graph(cam_off, spots, rects, luts, matrix):
    """Filter lines that lay input 1 (the camera) over [desk], ending in [mix]. Each place is its own copy of the camera, ended
    after its last use: keying full screen is most of the work of a render, and usually only the opening needs it."""
    g, last = [], "desk"; names = "".join(f"[c{i}]" for i in range(len(spots)))
    g.append(f"[1:v]setpts=PTS-({cam_off:.4f})/TB,fps={FPS}:start_time=0,split={len(spots)}{names}")
    for i, (spot, spans) in enumerate(spots.items()):
        x, y, w, h = (round(rects[spot][k]) // 2 * 2 for k in "xywh"); end = "mix" if i == len(spots) - 1 else f"m{i}"
        cut = f"trim=end_frame={spans[-1][1]},"
        if luts:
            g += [f"[c{i}]{cut}scale={w}:{h}:in_color_matrix={matrix},format=gbrp,split[a{i}][b{i}]", f"[a{i}]lut3d=file={luts[0]},extractplanes=g[k{i}]",
                  f"[b{i}]lut3d=file={luts[1]},scale=out_color_matrix={matrix}:out_range=tv,format=yuv420p[f{i}]", f"[f{i}][k{i}]alphamerge[p{i}]"]
        else: g.append(f"[c{i}]{cut}scale={w}:{h},format=yuv420p[p{i}]")
        on = add_up([f"between(n,{a},{b - 1})" for a, b in spans])
        g.append(f"[{last}][p{i}]overlay=x={x}:y={y}:eof_action=pass:enable='{on}'[{end}]"); last = end
    return g


def render(d, out, opts):
    d, out = os.path.abspath(d), os.path.abspath(out)   # ffmpeg runs in the session folder
    s = load_session(d); ed = json.load(open(os.path.join(d, "edit.json")))
    thumb = opts["thumbnail"] if opts["thumbnail"] and os.path.exists(opts["thumbnail"]) else ""; edits, pre = ed["edits"], 0
    if thumb: edits, pre = opening(edits, ed["words"], s["dur"], opts["keep"])
    ps = pieces(s["dur"], edits)
    if not ps: raise SystemExit("every part of this recording is cut")
    total = (sum(length(p) for p in ps) + pre) / FPS
    say(f"sound: {s['dur'] / 60:.1f} min becomes {total / 60:.1f} min", 0.02)
    R = 48000; a = audio(s, R); spf = R // FPS; fade = np.linspace(0, 1, int(0.006 * R), dtype=np.float32); parts = [np.zeros(pre * spf, np.float32)] if pre else []
    for f0, f1, st in ps:
        n = length((f0, f1, st)) * spf
        if st > 1: parts.append(np.zeros(n, np.float32)); continue   # no keyboard chatter at 8x
        x = a[f0 * spf:f0 * spf + n].copy()
        if len(x) < n: x = np.pad(x, (0, n - len(x)))
        if len(x) > 2 * len(fade): x[:len(fade)] *= fade; x[-len(fade):] *= fade[::-1]
        parts.append(x)
    voice = np.concatenate(parts)
    wav, graph, part = os.path.join(d, "_voice.wav"), os.path.join(d, "_graph.txt"), out + ".part.mp4"; p = None
    luts = ["_key-alpha.cube", "_key-color.cube"]   # relative: lesson names have commas and quotes, which a filter would trip over
    try:
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "f32le", "-ar", str(R), "-ac", "1", "-i", "-", "-c:a", "pcm_f32le", wav], input=voice.tobytes(), check=True)
        gain = opts["voiceLufs"] - (lufs(wav) or opts["voiceLufs"])
        exe, enc = ff()
        ins = ["-i", s["desk"]]; g = [f"[0:v]fps={FPS}:start_time=0,format=yuv420p[desk]"]; last = "desk"
        if s["cam"] and opts["camera"]:
            ins += ["-i", s["cam"]]; base = s["meta"].get("recordStart") or s["meta"].get("startedAt") or 0
            if opts["key"]: write_luts(opts["key"], *(os.path.join(d, f) for f in luts))
            g += camera_graph(s["camOff"], camera_spots(s["events"], base, opts, s["dur"]), opts["rects"], opts["key"] and luts, color_matrix(s["cam"])); last = "mix"
        ai = ins.count("-i"); ins += ["-i", wav]
        g.append(f"[{last}]select='{select_expr(ps)}',setpts=N/({FPS}*TB)" + (f",tpad=start={pre}:start_mode=clone[body]" if thumb else "[v]"))
        if thumb:
            g += [f"[{ins.count('-i')}:v]scale=1920:1080:out_color_matrix=bt709:out_range=tv,format=yuva420p,fade=t=out:st={pre / FPS + THUMB_FADE_AFTER:.3f}:d={THUMB_FADE}:alpha=1[thumb]", "[body][thumb]overlay=eof_action=pass[v]"]
            ins += ["-loop", "1", "-framerate", str(FPS), "-t", f"{pre / FPS + THUMB_FADE_AFTER + THUMB_FADE + 0.1:.3f}", "-i", thumb]
        g.append(f"[{ai}:a]volume={gain:.2f}dB,alimiter=limit=0.84:level=0:latency=1,aformat=channel_layouts=stereo[voice]")
        am = "voice"
        if opts["music"] and os.path.exists(opts["music"]):
            mg = opts["musicLufs"] - (lufs(opts["music"]) or opts["musicLufs"])
            mi = ins.count("-i"); ins += ["-stream_loop", "-1", "-i", opts["music"]]
            g += [f"[{mi}:a]atrim=0:{total:.3f},asetpts=PTS-STARTPTS,aresample={R},aformat=channel_layouts=stereo,volume={mg:.2f}dB,afade=t=in:d=3,afade=t=out:st={max(0, total - 4):.3f}:d=4[mus]",
                  "[voice][mus]amix=inputs=2:duration=first:normalize=0[aout]"]; am = "aout"
        open(graph, "w").write(";\n".join(g))
        cmd = [exe, "-y", "-v", "error", "-nostdin", "-progress", "pipe:1", *ins, "-/filter_complex", graph, "-map", "[v]", "-map", f"[{am}]", "-r", str(FPS), *enc,
               "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-t", f"{total:.3f}", "-movflags", "+faststart", part]
        log = open(os.path.join(d, "_render.log"), "w+")
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=log, text=True, cwd=d)
        for line in p.stdout:
            if line.startswith("out_time_us="):
                try: t = int(line.split("=")[1]) / 1e6
                except ValueError: continue
                say(f"video {t / 60:.1f} of {total / 60:.1f} min", 0.1 + 0.88 * min(1, t / total))
        if p.wait():
            log.seek(0); raise SystemExit("ffmpeg failed: " + log.read()[-600:])
        got = duration(part)
        if abs(got - total) > 0.5: raise SystemExit(f"the video came out {got:.1f} s long instead of {total:.1f} s")
        n = captions(ed["words"], ps, os.path.splitext(out)[0] + ".srt", pre / FPS)
        os.replace(part, out)
        os.remove(log.name)
        say(f"done: {total / 60:.1f} min, {n} captions", 1)
    finally:
        # also when it failed or was canceled: the sound alone is 700 MB an hour, and half a video sits in the videos folder
        if p and p.poll() is None: p.kill(); p.wait()
        for f in (wav, graph, part, *(os.path.join(d, f) for f in luts)): os.path.exists(f) and os.remove(f)


def canceled(*_):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)   # uv passes on the one the whole group already got; let the clean-up finish
    raise SystemExit("canceled")


def main(av):
    o = dict(OPTS)
    if "--opts" in av: k = av.index("--opts"); o.update(json.loads(av[k + 1])); del av[k:k + 2]
    if len(av) == 2 and av[0] == "analyze": analyze(av[1], o)
    elif len(av) == 3 and av[0] == "render": signal.signal(signal.SIGTERM, canceled); render(av[1], av[2], o)
    else: raise SystemExit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
