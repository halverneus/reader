"""Tests for recorder/teach_edit.py. Plain python3 and the standard library: `python3 -m unittest discover -s test`.

numpy and the speech model live in uv's environment, not here, so numpy is replaced by a stub that knows the one thing the
cut math asks of it. Nothing here opens a microphone, a camera or a screen."""
import os, re, shutil, subprocess, sys, tempfile, unittest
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


if __name__ == "__main__":
    unittest.main()
