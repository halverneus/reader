"""Tests for recorder/teach_edit.py. Plain python3 and the standard library: `python3 -m unittest discover -s test`.

numpy and the speech model live in uv's environment, not here, so numpy is replaced by a stub that knows the one thing the
cut math asks of it. Nothing here opens a microphone, a camera or a screen."""
import os, re, shutil, subprocess, sys, unittest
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


if __name__ == "__main__":
    unittest.main()
