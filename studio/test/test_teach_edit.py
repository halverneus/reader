"""Tests for recorder/teach_edit.py. Plain python3 and the standard library: `python3 -m unittest discover -s test`.

numpy and the speech model live in uv's environment, not here, so numpy is replaced by a stub that knows the one thing the
cut math asks of it. Nothing here opens a microphone, a camera or a screen."""
import json, os, re, shutil, signal, subprocess, sys, tempfile, unittest, warnings
from unittest import mock


class Steps(list):
    """np.ones(n) as far as pieces() is concerned: assigning a number to a slice fills it."""
    def __setitem__(self, k, v):
        if isinstance(k, slice): v = [v] * len(range(*k.indices(len(self))))
        super().__setitem__(k, v)


np = mock.MagicMock(name="numpy")
np.ones = lambda n, _type=None: Steps([1] * n)
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "recorder"))
with mock.patch.dict(sys.modules, {"numpy": np}):
    import teach_edit as T


def cut(a, b, on=True): return {"kind": "pause", "from": a, "to": b, "on": on}
def fast(a, b, speed): return {"kind": "fast", "from": a, "to": b, "speed": speed, "on": True}


class FrameSelection(unittest.TestCase):
    MANY = [cut(i, i + 0.4) for i in range(600)]   # a 10 minute lesson with a pause every second

    def frames(self, expr, total):
        """What ffmpeg's select would keep, worked out in Python."""
        code = compile(expr.replace("\\,", ",").replace("not(", "no("), "expr", "eval")
        env = {"between": lambda x, a, b: a <= x <= b, "mod": lambda a, b: a % b, "no": lambda x: x == 0}
        return [n for n in range(total) if eval(code, env, {"n": n})]

    def test_keeps_exactly_the_frames_the_sound_was_cut_to(self):
        ps = T.pieces(30, [cut(3, 5), fast(10, 20.5, 7), cut(25, 26, on=False)])
        want = [n for a, b, st in ps for n in range(a, b, st)]
        self.assertEqual(self.frames(T.select_expr(ps), 900), want)
        self.assertEqual(len(want), sum(T.length(p) for p in ps))

    def test_many_cuts_stay_inside_ffmpegs_nesting_limit(self):
        # ffmpeg reads a+b+c+… as ((a+b)+c)+…, one level per term, and refuses about 100 levels
        # with "Cannot allocate memory": a lesson with that many pauses could never be rendered
        expr = T.select_expr(T.pieces(600, self.MANY))
        depth = [0]; worst = 0
        for ch in expr:
            if ch == "(": depth.append(0)
            elif ch == ")": depth.pop()
            elif ch == "+": depth[-1] += 1
            worst = max(worst, sum(depth) + len(depth))
        self.assertLess(worst, 50)

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is not installed")
    def test_ffmpeg_accepts_many_cuts(self):
        ps = T.pieces(20, [cut(i / 10, i / 10 + 0.05) for i in range(200)])
        r = subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", "-f", "lavfi", "-i", "color=s=16x16:r=30:d=20", "-vf", f"select='{T.select_expr(ps)}'",
                            "-fps_mode", "passthrough", "-f", "null", "-"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr[-300:])
        self.assertEqual(int(re.findall(r"frame=\s*(\d+)", r.stderr)[-1]), sum(T.length(p) for p in ps))


class Captions(unittest.TestCase):
    def srt(self, words, ps):
        """[(start, end, text)] in seconds, read back from the file."""
        with tempfile.TemporaryDirectory() as d:
            T.captions(words, ps, os.path.join(d, "x.srt"))
            with open(os.path.join(d, "x.srt")) as f: blocks = f.read().strip().split("\n\n")
        sec = lambda t: sum(int(v) * k for v, k in zip(re.split("[:,]", t), (3600, 60, 1, 0.001)))
        out = []
        for b in blocks:
            _n, times, text = b.split("\n", 2); a, e = times.split(" --> "); out.append((sec(a), sec(e), text))
        return out

    def test_times_follow_the_cuts_and_the_speed_ups(self):
        ps = T.pieces(60, [cut(5, 10), fast(20, 30, 8)])
        w = lambda t, s: {"w": t, "s": s, "e": s + 0.4, "u": 0}
        got = self.srt([w("before", 2), w("gone", 7), w("after", 12), w("later", 40)], ps)
        self.assertEqual([t for _, _, t in got], ["before", "after", "later"])
        fast_len = 38 / 30   # 300 frames, every 8th kept
        for (a, _, _), want in zip(got, (2.02, 7.02, 40.02 - 5 - 10 + fast_len)): self.assertAlmostEqual(a, want, delta=0.002)

    def test_a_time_just_under_a_whole_second_does_not_jump_back(self):
        # 1.9996 s was written as 00:00:01,000, almost a second early
        a, e, _ = self.srt([{"w": "hi", "s": 1.9796, "e": 2.4, "u": 0}], T.pieces(10, []))[0]
        self.assertAlmostEqual(a, 2.0, delta=0.002)
        a, e, _ = self.srt([{"w": "hi", "s": 59.9796, "e": 60.4, "u": 0}], T.pieces(70, []))[0]
        self.assertAlmostEqual(a, 60.0, delta=0.002)


def speech(text, at=0.0):
    """Words of 0.3 s, 0.1 s apart. "|" is a one second pause, and starts a new stretch of speech."""
    words, spans, u, new = [], [], 0, True
    for w in text.split():
        if w == "|": at += 1.0; u += 1; new = True; continue
        words.append({"w": w, "s": round(at, 3), "e": round(at + 0.3, 3), "u": u})
        if new: spans.append([at, at + 0.3]); new = False
        spans[-1][1] = at + 0.3; at += 0.4
    return words, [tuple(s) for s in spans]


class RedoCuts(unittest.TestCase):
    def kept(self, words, spans, marks=()):
        """What is still heard once the cuts that are switched on are made."""
        gone = [T.redo_span(c, words, spans, 999) for c in T.find_redos(words, list(marks), spans) if c["on"]]
        return " ".join(w["w"] for w in words if not any(a <= w["s"] and w["e"] <= b + 0.2 for a, b in gone))

    def test_a_flub_goes_and_the_retake_stays(self):
        words, spans = speech("All good here. | The loop runs from zero | redo that | The loop runs from one to ten.")
        self.assertEqual(self.kept(words, spans), "All good here. The loop runs from one to ten.")

    def test_a_cut_does_not_bite_the_sentence_before_it(self):
        # no pause between "here." and the flub: the cut used to begin 0.4 s before the flub, inside "here."
        words, spans = speech("All good here. The loop runs from zero | redo that | The loop runs from one to ten.")
        c, = T.find_redos(words, [], spans)
        a, _ = T.redo_span(c, words, spans, 999)
        self.assertGreaterEqual(a, words[2]["e"])
        self.assertLessEqual(a, words[3]["s"])

    def test_the_button_and_the_words_together_are_one_redo(self):
        # button, then "redo that", then a retake that starts differently: "redo that" itself stayed in the video
        words, spans = speech("All good here. | The loop runs from zero | redo that | Now a loop counts from one to ten.")
        press = words[8]["s"] - 0.7   # in the pause before "redo that"
        self.assertEqual(self.kept(words, spans, [press]), "All good here. Now a loop counts from one to ten.")
        self.assertEqual(len(T.find_redos(words, [press], spans)), 1)

    def test_the_button_does_not_shorten_the_cut_the_words_would_make(self):
        # the retake comes more than 4 s after the press, and the flub has a pause in the middle: only its second half went
        words, spans = speech("All good here. | The loop runs | from zero | redo that | | | | The loop runs from one to ten.")
        press = words[8]["s"] - 0.7
        self.assertEqual(self.kept(words, spans, [press]), "All good here. The loop runs from one to ten.")

    def test_the_button_confirms_a_misheard_redo_that(self):
        words, spans = speech("All good here. | The loop runs from zero | read that | Now a loop counts from one to ten.")
        self.assertIn("read that", self.kept(words, spans))   # on its own it is only proposed
        self.assertEqual(self.kept(words, spans, [words[8]["s"] - 0.7]), "All good here. Now a loop counts from one to ten.")

    def test_redo_that_said_twice_goes_twice(self):
        words, spans = speech("All good here. | The loop runs from zero | redo that | redo that | The loop runs from one to ten.")
        self.assertEqual(self.kept(words, spans), "All good here. The loop runs from one to ten.")

    def test_the_button_alone(self):
        words, spans = speech("All good here. | The loop runs from zero | The loop runs from one to ten.")
        self.assertEqual(self.kept(words, spans, [words[7]["e"] + 0.3]), "All good here. The loop runs from one to ten.")

    def test_a_cut_after_a_pause_leaves_a_breath(self):
        words, spans = speech("All good here. | The loop runs from zero | redo that | The loop runs from one to ten.")
        c, = T.find_redos(words, [], spans)
        a, b = T.redo_span(c, words, spans, 999)
        self.assertAlmostEqual(a, words[3]["s"] - 0.4); self.assertAlmostEqual(b, c["to"] - 0.2)


class WordTimes(unittest.TestCase):
    """The speech model gives numpy numbers. Comparing those gives a numpy bool, which JSON refuses: a "redo that" without
    pauses around it and without a matching retake lost the whole analysis (Week 02, 2026-12-31)."""
    def test_times_are_plain_numbers(self):
        class NpFloat(float):
            def __add__(self, o): return NpFloat(float(self) + float(o))
            __radd__ = __add__
            def __round__(self, n=None): return NpFloat(round(float(self), n))
        word = mock.Mock(word=" redo", start=NpFloat(0.5), end=NpFloat(0.8))
        fw = mock.MagicMock(); fw.WhisperModel.return_value.transcribe.return_value = ([mock.Mock(words=[word])], None)
        with mock.patch.dict(sys.modules, {"faster_whisper": fw}), mock.patch.object(T, "say"):
            w, = T.transcribe([0] * T.SR * 2, [(0.2, 1.5)], {"model": "x"})
        self.assertIs(type(w["s"]), float); self.assertIs(type(w["e"]), float)

    def heard(self, *segments):
        segs = [mock.Mock(words=[mock.Mock(word=" " + w, start=a, end=b) for w, a, b in s]) for s in segments]
        fw = mock.MagicMock(); fw.WhisperModel.return_value.transcribe.return_value = (segs, None)
        with mock.patch.dict(sys.modules, {"faster_whisper": fw}), mock.patch.object(T, "say"):
            return " ".join(w["w"] for w in T.transcribe([0] * T.SR * 5, [(0.2, 4.0)], {"model": "x"}))

    def test_an_invented_sentence_is_dropped(self):
        real = [("And", 0, 0.5), ("42", 0.5, 0.8)]
        self.assertEqual(self.heard(real, [("start", 1.5, 1.52), ("with", 1.52, 1.8), ("the", 1.8, 1.8), ("redo", 1.8, 1.8), ("that", 1.8, 1.8)]), "And 42")

    def test_a_quick_word_or_two_is_not(self):
        self.assertEqual(self.heard([("we're", 0, 0.2), ("going", 0.2, 0.2), ("to", 0.2, 0.2), ("do", 0.2, 0.4), ("it", 0.4, 0.6)], [("redo", 1, 1.2), ("that", 1.2, 1.2)]), "we're going to do it redo that")


class ScreenMotion(unittest.TestCase):
    def scan(self, ffmpeg):
        """motion() with this Python source standing in for ffmpeg."""
        still = mock.MagicMock(); still.__gt__ = lambda *_: mock.Mock(sum=lambda: 0)   # no pixel differs
        popen, box = subprocess.Popen, {}
        def start(_cmd, **kw): box["p"] = popen([sys.executable, "-c", ffmpeg], **kw); return box["p"]
        self.addCleanup(lambda: box["p"].stdout.close())
        with mock.patch.object(T.subprocess, "Popen", start), mock.patch.multiple(T.np, array=list, abs=lambda _: still): return T.motion({"desk": "desktop.mkv"})
    FRAMES = "import sys; sys.stdout.buffer.write(bytes(480 * 270 * 3)); sys.stdout.flush()"

    def test_a_whole_recording(self):
        steps, rate = self.scan(self.FRAMES)
        self.assertEqual((len(steps), rate), (3, 4))

    def test_a_scan_that_stops_early_is_an_error_and_not_a_still_screen(self):
        # it used to pass for a screen where nothing moves, and silent typing was then cut out as a pause
        for ffmpeg in (self.FRAMES + "; sys.exit(1)", "import sys; sys.exit(1)", ""):
            with self.assertRaises(SystemExit): self.scan(ffmpeg)


class Opening(unittest.TestCase):
    """The first word is heard at 2.067 s or later, once the thumbnail is gone."""
    def first_word(self, at, edits):
        words = [{"w": "Hi", "s": at, "e": at + 0.3}]
        edits, pre = T.opening(edits, words, 20, 0.3); f, _ = T.to_output(T.pieces(20, edits))
        return f(at) + pre / T.FPS, pre / T.FPS

    def test_silence_before_the_first_word_is_used(self):
        word, pre = self.first_word(3.0, [cut(0, 2.7)])
        self.assertAlmostEqual(word, 2.067, delta=0.04); self.assertAlmostEqual(pre, 1.0, delta=0.04)

    def test_a_word_right_away_holds_the_thumbnail_longer(self):
        word, pre = self.first_word(0.1, [])
        self.assertAlmostEqual(word, 2.067, delta=0.04); self.assertGreater(pre, 1.9)

    def test_captions_wait_for_it_too(self):
        with tempfile.TemporaryDirectory() as d:
            T.captions([{"w": "Hi", "s": 1.0, "e": 1.4, "u": 0}], T.pieces(10, []), os.path.join(d, "x.srt"), 2.0)
            with open(os.path.join(d, "x.srt")) as f: self.assertIn("00:00:03,020 -->", f.read())


class Camera(unittest.TestCase):
    RECTS = {"full": {"x": 0, "y": 0, "w": 1920, "h": 1080}, "br": {"x": 1152, "y": 648, "w": 768, "h": 432}, "bl": {"x": 0, "y": 648, "w": 768, "h": 432}}
    KEY = {"color": "#00ff01", "similarity": 0.4, "smoothness": 0.08, "spill": 0.5}
    move = staticmethod(lambda t, to: {"kind": "cam", "to": to, "t": 1000 + t * 1000})

    def spots(self, *evs): return T.camera_spots(list(evs), 1000, {"spot": "bl", "rects": self.RECTS}, 10)

    def test_a_camera_that_never_moved_follows_the_setting(self):
        self.assertEqual(self.spots(), {"bl": [(0, 300)]})
        self.assertEqual(self.spots(self.move(0, "br")), {"bl": [(0, 300)]})

    def test_moves_are_followed(self):
        self.assertEqual(self.spots(self.move(0, "full"), self.move(2, "br"), self.move(8, "full")), {"full": [(0, 60), (240, 300)], "br": [(60, 240)]})

    def test_the_key_takes_the_screen_and_leaves_the_person(self):
        alpha = lambda *c: T.chroma_key(*c, self.KEY)[0]
        self.assertEqual(alpha(0, 1, 0), 0)
        for person in ((0.8, 0.6, 0.5), (0.1, 0.1, 0.1), (1, 1, 1), (0.1, 0.2, 0.6)): self.assertEqual(alpha(*person), 1)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg is not installed")
    def test_the_video_shows_the_screen_where_the_green_was(self):
        """A blue screen, a camera with a red block in front of green: full screen for a second, then the corner."""
        with tempfile.TemporaryDirectory() as d:
            cam, luts = os.path.join(d, "cam.mkv"), ["a.cube", "c.cube"]
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=0x00ff01:s=1920x1080:r=30:d=2,format=gbrp,drawbox=x=768:y=432:w=384:h=216:color=0xc83c32:t=fill,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
                            "-c:v", "libx264", "-crf", "8", "-colorspace", "bt709", cam], check=True)
            T.write_luts(self.KEY, *(os.path.join(d, f) for f in luts))
            g = ["[0:v]fps=30:start_time=0,format=yuv420p[desk]"] + T.camera_graph(0, {"full": [(0, 30)], "br": [(30, 60)]}, self.RECTS, luts, T.color_matrix(cam))
            g.append("[mix]select='eq(n,10)+eq(n,50)',scale=in_color_matrix=bt709,format=rgb24[v]")
            r = subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=0x2040c0:s=1920x1080:r=30:d=2,scale=out_color_matrix=bt709,format=yuv420p", "-i", cam,
                                "-filter_complex", ";".join(g), "-map", "[v]", "-fps_mode", "passthrough", "-f", "rawvideo", "-"], capture_output=True, cwd=d)
        self.assertEqual(len(r.stdout), 2 * 1920 * 1080 * 3, r.stderr[-400:])
        def px(frame, x, y): i = (frame * 1080 * 1920 + y * 1920 + x) * 3; return tuple(r.stdout[i:i + 3])
        def like(got, want): self.assertTrue(all(abs(a - b) <= 6 for a, b in zip(got, want)), f"{got} is not {want}")
        blue, red = (0x20, 0x40, 0xc0), (0xc8, 0x3c, 0x32)
        like(px(0, 960, 540), red); like(px(0, 200, 200), blue); like(px(0, 1800, 1000), blue)
        like(px(1, 1536, 864), red); like(px(1, 960, 540), blue); like(px(1, 1200, 700), blue)


class RenderCleansUp(unittest.TestCase):
    """render() with the sound faked and a stand-in for the ffmpeg that writes the video."""
    def setUp(self):
        warnings.simplefilter("ignore", ResourceWarning)
        self.d = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, self.d); self.out = os.path.join(self.d, "Lesson.mp4")
        with open(os.path.join(self.d, "edit.json"), "w") as f: json.dump({"edits": [], "words": []}, f)
        old = signal.getsignal(signal.SIGTERM); self.addCleanup(signal.signal, signal.SIGTERM, old)

    def render(self, encoder, after=lambda child: None):
        """encoder: Python source run instead of ffmpeg, with the partial video's path in PART. Returns (error, child)."""
        popen, box = subprocess.Popen, {}
        def start(cmd, **kw):
            box["child"] = popen([sys.executable, "-c", f"PART = {cmd[-1]!r}\nopen(PART, 'w').write('half a video')\n" + encoder], **kw)
            after(box["child"]); return box["child"]
        def run(cmd, **_kw): open(cmd[-1], "w").close(); return mock.Mock(returncode=0)   # _voice.wav
        s = {"dur": 2.0, "desk": "desktop.mkv", "cam": None, "camOff": 0.0, "micOff": 0.0}
        with mock.patch.multiple(T, load_session=lambda _d: s, audio=mock.DEFAULT, lufs=lambda _p: -15.0, ff=lambda: ("ffmpeg", []), duration=lambda _p: 2.0, say=mock.DEFAULT), \
             mock.patch.object(T.subprocess, "run", run), mock.patch.object(T.subprocess, "Popen", start):
            try: T.main(["render", self.d, self.out]); err = None
            except SystemExit as e: err = str(e)
        box["child"].stdout.close()
        return err, box["child"]

    def left(self): return sorted(os.listdir(self.d))

    def test_a_finished_render_leaves_the_video_and_its_captions(self):
        err, _ = self.render("")
        self.assertIsNone(err); self.assertEqual(self.left(), ["Lesson.mp4", "Lesson.srt", "edit.json"])

    def test_a_failed_render_leaves_only_its_log(self):
        err, _ = self.render("import sys; sys.exit('no space left')")
        self.assertIn("no space left", err); self.assertEqual(self.left(), ["_render.log", "edit.json"])

    def test_cancel_stops_ffmpeg_and_leaves_no_half_video(self):
        def cancel(_child):
            signal.signal(signal.SIGALRM, lambda *_: os.kill(os.getpid(), signal.SIGTERM)); signal.setitimer(signal.ITIMER_REAL, 0.5)
        if signal.getsignal(signal.SIGTERM) == signal.SIG_DFL: signal.signal(signal.SIGTERM, lambda *_: sys.exit("not handled"))   # do not take the test run down
        err, child = self.render("import time; time.sleep(20)", cancel)
        try: self.assertIsNotNone(child.poll(), "ffmpeg was left running")
        finally: child.kill(); child.wait()
        self.assertEqual(err, "canceled"); self.assertEqual(self.left(), ["_render.log", "edit.json"])


if __name__ == "__main__":
    unittest.main()
