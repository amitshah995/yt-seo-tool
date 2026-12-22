"""Worker tests. Run:  python3 -m unittest discover -s tests/worker -v

Real Groq / Supabase REST / Colab / Drive use nahi hota: Groq mock hai, Supabase RPC/PATCH asli Postgres
(migrations 001+002) par psql adapters se chalta hai. Postgres na mile to DB tests skip hote hain.
Env: TEST_PSQL (default "psql -h /tmp/pg -p 5433 -U postgres"), TEST_DB (default test_worker).
"""
import csv
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "worker"))
import worker  # noqa: E402

PSQL = shlex.split(os.environ.get("TEST_PSQL", "psql -h /tmp/pg -p 5433 -U postgres"))
DB = os.environ.get("TEST_DB", "test_worker")
FRAMES = Path("/tmp/worker_test_frames")

TMP = None
VIDEO = None
DB_OK = False


# ---------------------------------------------------------------- psql-backed Supabase adapters
def psql_out(sql, db=DB):
    r = subprocess.run(PSQL + ["-d", db, "-v", "ON_ERROR_STOP=1", "-X", "-q", "-A", "-t", "-c", sql],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"psql: {r.stderr}")
    return r.stdout.strip()


def lit(v):
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return str(v)
    if isinstance(v, (dict, list)):
        v = json.dumps(v, ensure_ascii=False)
    s = str(v)
    assert "$q$" not in s
    return f"$q${s}$q$"


def fake_sb_rpc(fn, payload):
    args = ", ".join(f"{k} => {lit(v)}" for k, v in payload.items())
    if fn in ("claim_next_job", "claim_next_post"):
        return json.loads(psql_out(f"select coalesce(json_agg(t), '[]'::json) from {fn}({args}) t"))
    return json.loads(psql_out(f"select to_json({fn}({args}))"))


def fake_sb_patch(table, match, data):
    sets = ", ".join(f"{k} = {lit(v)}" for k, v in data.items())
    where = " and ".join(f"{k} = {lit(v)}" for k, v in match.items())
    psql_out(f"update {table} set {sets} where {where}")


def fake_sb_upsert(table, row, on_conflict):
    cols = ", ".join(row)
    vals = ", ".join(lit(v) for v in row.values())
    upd = ", ".join(f"{k} = excluded.{k}" for k in row if k != on_conflict)
    psql_out(f"insert into {table} ({cols}) values ({vals}) on conflict ({on_conflict}) do update set {upd}")


def add_job(**kw):
    d = dict(brand="Test", project="ShortsTool", source_path="ShortsTool/inbox/test.mp4", num_shorts=3,
             language="hi", caption_script="roman", layout="blurfit", brand_rules="Koi guarantee ya medical claim nahi")
    d.update(kw)
    cols = ", ".join(d)
    vals = ", ".join(lit(v) for v in d.values())
    return psql_out(f"insert into clip_jobs ({cols}) values ({vals}) returning id").splitlines()[0]


def get_job(jid):
    return json.loads(psql_out(f"select row_to_json(t) from clip_jobs t where id = {lit(jid)}"))


# ---------------------------------------------------------------- fake Groq
class FakeGroq:
    def __init__(self):
        self.calls = {"transcribe": 0, "pick": 0, "meta": 0, "roman": 0}
        self.no_words = False
        self.last_data = None

    def post(self, path, **kw):
        assert path == "/audio/transcriptions"
        self.calls["transcribe"] += 1
        name, data = kw["files"]["file"]
        ci = int(re.search(r"chunk_(\d+)", name).group(1))
        tmp = Path(TMP) / f"fake_{name}"
        tmp.write_bytes(data)
        dur = worker.probe_duration(tmp)
        self.last_data = kw["data"]
        segs, words = [], []
        for k in range(int(dur // 3)):
            toks = f"यह एक परीक्षण वाक्य है नंबर {ci * 100 + k} जो काफी लंबा है".split()
            segs.append({"start": k * 3.0, "end": k * 3.0 + 2.9, "text": " ".join(toks), "no_speech_prob": 0.01})
            for j, t in enumerate(toks):
                words.append({"word": t, "start": k * 3.0 + j * 0.3, "end": k * 3.0 + j * 0.3 + 0.28})
        res = {"segments": segs}
        if not self.no_words and ("timestamp_granularities[]", "word") in kw["data"]:
            res["words"] = words
        return res

    def chat(self, system, user, **kw):
        if "Transliterate" in system:
            self.calls["roman"] += 1
            lines = json.loads(user)["lines"]
            return {"lines": [f"yeh ek test vakya hai {i}" for i, _ in enumerate(lines)]}
        if "video editor" in system:
            self.calls["pick"] += 1
            ts = [int(x) for x in re.findall(r"^\[(\d+)\]", user, re.M)]
            t0 = ts[0]
            return {"clips": [
                {"start": t0, "end": t0 + 14, "score": 9, "hook": f"hook {t0}"},
                {"start": t0 + 15, "end": t0 + 27, "score": 5, "hook": f"hook b {t0}"},
                {"start": 5, "end": 2, "score": 10},       # invalid (end < start)
                {"start": "x", "end": "y"},                 # invalid types
            ]}
        if "metadata" in system:
            self.calls["meta"] += 1
            return {"title": "Test title " + "x" * 5, "description": "Line one\nLine two?",
                    "hashtags": ["Test", "#hindi", "shorts", "Test"], "tags": ["a", "b", "c", "d", "e", "f", "g", "h"]}
        raise AssertionError("unexpected chat: " + system[:60])


def ffprobe_json(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                          "stream=codec_type,codec_name,width,height:format=duration", "-of", "json", str(path)],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def setUpModule():
    global TMP, VIDEO, DB_OK
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        raise unittest.SkipTest("ffmpeg nahi mila")
    TMP = tempfile.mkdtemp(prefix="worker_test_")
    VIDEO = Path(TMP) / "test.mp4"
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                    "testsrc2=size=1280x720:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
                    "-t", "90", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    str(VIDEO)], check=True)
    r = subprocess.run(PSQL + ["-d", "postgres", "-X", "-q", "-c", "select 1"], capture_output=True, text=True)
    if r.returncode == 0:
        for role in ("anon", "authenticated", "service_role"):
            subprocess.run(PSQL + ["-d", "postgres", "-X", "-q", "-c", f"create role {role}"], capture_output=True)
        subprocess.run(PSQL + ["-d", "postgres", "-X", "-q", "-c", f"drop database if exists {DB}"], check=True,
                       capture_output=True)
        subprocess.run(PSQL + ["-d", "postgres", "-X", "-q", "-c", f"create database {DB}"], check=True,
                       capture_output=True)
        for f in ("001_clip_jobs.sql", "002_brands_channels_posts.sql", "003_caption_style.sql"):
            subprocess.run(PSQL + ["-d", DB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", str(REPO / "supabase" / f)],
                           check=True, capture_output=True)
        DB_OK = True
    FRAMES.mkdir(exist_ok=True)


def tearDownModule():
    if TMP:
        shutil.rmtree(TMP, ignore_errors=True)


class Base(unittest.TestCase):
    def setUp(self):
        self.drive = Path(TMP) / "drive"
        self.work = Path(TMP) / "work"
        shutil.rmtree(self.drive, ignore_errors=True)
        shutil.rmtree(self.work, ignore_errors=True)
        (self.drive / "ShortsTool" / "inbox").mkdir(parents=True)
        shutil.copy(VIDEO, self.drive / "ShortsTool" / "inbox" / "test.mp4")
        self.groq = FakeGroq()
        for name, val in dict(DRIVE_ROOT=str(self.drive), WORK_ROOT=str(self.work), CHUNK_SECONDS=30,
                              WINDOW_SECONDS=30, MIN_CLIP=10, MAX_CLIP=25, POLL_SECONDS=0, MAX_ATTEMPTS=3).items():
            p = mock.patch.object(worker, name, val)
            p.start()
            self.addCleanup(p.stop)
        for name, fn in dict(groq_post=self.groq.post, groq_chat_json=self.groq.chat).items():
            p = mock.patch.object(worker, name, fn)
            p.start()
            self.addCleanup(p.stop)
        if DB_OK:
            for name, fn in dict(sb_rpc=fake_sb_rpc, sb_patch=fake_sb_patch, sb_upsert=fake_sb_upsert).items():
                p = mock.patch.object(worker, name, fn)
                p.start()
                self.addCleanup(p.stop)
            psql_out("truncate clip_jobs cascade; truncate worker_heartbeat")


# ---------------------------------------------------------------- pure-logic tests (DB nahi chahiye)
def segs(n=30, step=3.0):
    return [{"start": i * step, "end": i * step + step - 0.1, "text": f"w{i} a b c"} for i in range(n)]


class TestSnapSelect(unittest.TestCase):
    def test_snap_basic(self):
        a, b = worker.snap(segs(), 10, 40, 20, 75)
        self.assertAlmostEqual(a, 9 - 0.15)
        self.assertAlmostEqual(b, 41.9 + 0.25)

    def test_snap_extends_short(self):
        a, b = worker.snap(segs(), 10, 14, 20, 75)
        self.assertGreaterEqual(b - a, 20)

    def test_snap_trims_long(self):
        a, b = worker.snap(segs(), 0, 80, 20, 30)
        self.assertEqual(a, 0.0)
        self.assertLessEqual(b - 0.25, 30)

    def test_snap_invalid(self):
        self.assertIsNone(worker.snap(segs(), 500, 530, 20, 75))
        self.assertIsNone(worker.snap(segs(), 30, 20, 20, 75))
        self.assertIsNone(worker.snap([], 0, 30, 20, 75))
        self.assertIsNone(worker.snap([{"start": 0, "end": 100, "text": "x"}], 0, 100, 20, 75))

    def test_snap_start_in_gap(self):
        s = [{"start": 0, "end": 5, "text": "a"}, {"start": 20, "end": 50, "text": "b"}]
        a, _ = worker.snap(s, 10, 45, 20, 75)
        self.assertAlmostEqual(a, 20 - 0.15)

    def test_snap_too_short_at_end_of_video(self):
        self.assertIsNone(worker.snap(segs(5), 9, 15, 20, 75))

    def test_select_top(self):
        c = [{"start": 0, "end": 30, "score": 5}, {"start": 20, "end": 50, "score": 9},
             {"start": 60, "end": 90, "score": 7}, {"start": 100, "end": 130, "score": 1}]
        out = worker.select_top(c, 2)
        self.assertEqual([x["score"] for x in out], [9, 7])  # overlap wala 5 hata, time order
        self.assertEqual(len(worker.select_top(c, 10)), 3)   # n se kam mile to jitne mile
        self.assertEqual(worker.select_top([], 3), [])
        adj = [{"start": 0, "end": 30, "score": 5}, {"start": 30.5, "end": 60, "score": 4}]
        self.assertEqual(len(worker.select_top(adj, 2, gap=1.0)), 1)  # gap se kam
        self.assertEqual(len(worker.select_top(adj, 2, gap=0.0)), 2)


class TestText(unittest.TestCase):
    def test_parse_json(self):
        self.assertEqual(worker.parse_json('noise {"a": {"b": "}"}} trailing'), {"a": {"b": "}"}})
        self.assertEqual(worker.parse_json('{"x": 1}'), {"x": 1})
        with self.assertRaises(ValueError):
            worker.parse_json("no json here")

    def test_clip_words_clip_relative(self):
        segs_ = [{"start": 0, "end": 4, "text": "a b c d", "words": [
                      {"word": "a", "start": 0.0, "end": 0.9}, {"word": "b", "start": 1.0, "end": 1.9},
                      {"word": "c", "start": 2.0, "end": 2.9}, {"word": "d", "start": 3.0, "end": 3.9}]},
                 {"start": 4, "end": 8, "text": "eight nine"}]  # words nahi: text se barabar baant
        w = worker.clip_words(segs_, 2, 8)
        self.assertEqual([x["word"] for x in w], ["c", "d", "eight", "nine"])
        self.assertAlmostEqual(w[0]["start"], 0.0)          # clip-relative
        self.assertTrue(all(x["end"] > x["start"] for x in w))
        self.assertEqual([x["start"] for x in w], sorted(x["start"] for x in w))
        self.assertAlmostEqual(w[2]["start"], 2.0)          # segment 4 se shuru, clip 2 se
        self.assertEqual(worker.clip_words(segs_, 20, 30), [])

    def test_seg_words_fallback_proportional(self):
        w = worker.seg_words({"start": 10, "end": 12, "text": "aa bbbb"})
        self.assertEqual(len(w), 2)
        self.assertAlmostEqual(w[0]["start"], 10)
        self.assertAlmostEqual(w[1]["end"], 12)
        self.assertLess(w[0]["end"] - w[0]["start"], w[1]["end"] - w[1]["start"])  # lamba shabd zyada time
        self.assertEqual(worker.seg_words({"start": 0, "end": 1, "text": "  "}), [])

    def _words(self, n, step=0.4):
        return [{"word": f"word{i}", "start": i * step, "end": i * step + step * 0.9} for i in range(n)]

    def test_group_blocks_limits(self):
        st = worker.caption_style_for({"caption_style": "hormozi"})
        ws = [{**w, "text": w["word"]} for w in self._words(7)]
        blocks = worker.group_blocks(ws, st)
        self.assertTrue(all(len(b) <= st["max_words"] for b in blocks))
        self.assertEqual([w["text"] for b in blocks for w in b], [w["text"] for w in ws])  # koi shabd gum nahi
        one = worker.caption_style_for({"caption_style": "oneword"})
        self.assertTrue(all(len(b) == 1 for b in worker.group_blocks(ws, one)))
        # vaakya ka ant naya block shuru karta hai
        ws2 = [{"text": t, "start": i * 0.3, "end": i * 0.3 + 0.2} for i, t in enumerate(["ek.", "do", "teen"])]
        self.assertEqual([len(b) for b in worker.group_blocks(ws2, st)], [1, 2])
        # lamba gap naya block
        ws3 = [{"text": "a", "start": 0, "end": 0.2}, {"text": "b", "start": 2.0, "end": 2.2}]
        self.assertEqual(len(worker.group_blocks(ws3, st)), 2)

    def test_style_selection(self):
        self.assertEqual(worker.caption_style_for({})["name"], "hormozi")
        self.assertEqual(worker.caption_style_for({"caption_style": "nonsense"})["name"], "hormozi")
        for name in worker.CAPTION_STYLES:
            self.assertEqual(worker.caption_style_for({"caption_style": name})["name"], name)
        native = worker.caption_style_for({"caption_script": "native", "language": "hi", "caption_style": "hormozi"})
        self.assertEqual(native["font"], "Lohit Devanagari")
        self.assertFalse(native["upper"])
        self.assertEqual(worker.caption_style_for({"caption_script": "roman", "language": "hi"})["font"],
                         "Montserrat ExtraBold")

    def test_ass_word_highlight(self):
        p = Path(tempfile.mkdtemp()) / "a.ass"
        words = [{"word": "hello", "start": 0.0, "end": 0.5}, {"word": "{wor\\ld}", "start": 0.5, "end": 1.0},
                 {"word": "  ", "start": 1.0, "end": 1.2}, {"word": "bye", "start": 1.2, "end": 1.6}]
        st = worker.caption_style_for({"caption_style": "hormozi"})
        n = worker.write_ass(p, words, st)
        t = p.read_text(encoding="utf-8")
        self.assertEqual(n, t.count("Dialogue:"))
        self.assertEqual(n, 3)                                  # khali shabd skip, har shabd ka ek event
        self.assertIn("PlayResX: 1080", t)
        self.assertIn("PlayResY: 1920", t)
        self.assertIn("Style: Default,Montserrat ExtraBold,104", t)
        self.assertIn("HELLO", t)                               # hormozi uppercase
        self.assertIn("(WORLD)", t)                             # { } escape, backslash hata
        self.assertNotIn("{wor", t)
        self.assertIn("\\alpha&HFF&", t)                        # reveal: na bole hue shabd chhupe
        self.assertIn("\\c&H00E5FF&", t)                        # #FFE500 ASS BGR mein
        ev = [l for l in t.splitlines() if l.startswith("Dialogue:")]
        self.assertTrue(ev[0].startswith("Dialogue: 0,0:00:00.00,0:00:00.50"))
        self.assertEqual(worker.ass_time(3725.5), "1:02:05.50")
        self.assertEqual(worker.ass_time(59.999), "0:01:00.00")  # 60.00 nahi
        self.assertEqual(worker.ass_time(-3), "0:00:00.00")

    def test_ass_every_style_and_box(self):
        words = self._words(6)
        for name in worker.CAPTION_STYLES:
            p = Path(tempfile.mkdtemp()) / f"{name}.ass"
            st = worker.caption_style_for({"caption_style": name})
            self.assertGreater(worker.write_ass(p, words, st), 0, name)
            t = p.read_text(encoding="utf-8")
            self.assertIn(f"Style: Default,{st['font']},{st['size']}", t)
            if st["effect"] == "highlight":
                self.assertIn("Style: Active,", t)
                self.assertIn("\\rActive", t)
            if st["effect"] == "pop":
                self.assertIn("\\fscx108", t)
        self.assertEqual(worker.write_ass(Path(tempfile.mkdtemp()) / "e.ass", [], st), 0)  # khali ok

    def test_romanize_words(self):
        words = [{"word": w, "start": i * 0.5, "end": i * 0.5 + 0.4, "seg": 0} for i, w in enumerate(["नमस्ते", "दोस्तों"])]
        words.append({"word": "hello", "start": 5, "end": 5.4, "seg": 1})
        with mock.patch.object(worker, "groq_chat_json") as g:
            g.return_value = {"lines": ["namaste dosto"]}
            out = worker.romanize_words(words)
            self.assertEqual([w["word"] for w in out], ["namaste", "dosto", "hello"])
            self.assertAlmostEqual(out[1]["start"], 0.5)        # shabd-ginti match: apna time
            g.return_value = {"lines": ["namaste mere pyare dosto"]}  # ginti alag: time barabar baant
            out = worker.romanize_words(words)
            self.assertEqual([w["word"] for w in out], ["namaste", "mere", "pyare", "dosto", "hello"])
            self.assertAlmostEqual(out[0]["start"], 0.0)
            self.assertAlmostEqual(out[3]["end"], 0.9, places=2)
            starts = [w["start"] for w in out]
            self.assertEqual(starts, sorted(starts))
            g.side_effect = RuntimeError("x")                   # error: original rehta hai
            self.assertEqual([w["word"] for w in worker.romanize_words(words)], ["नमस्ते", "दोस्तों", "hello"])
        with mock.patch.object(worker, "groq_chat_json") as g:
            worker.romanize_words([{"word": "hello", "start": 0, "end": 1, "seg": 0}])
            g.assert_not_called()

    def test_to_roman_paths(self):
        with mock.patch.object(worker, "groq_chat_json") as g:
            self.assertEqual(worker.to_roman(["hello world"]), ["hello world"])
            g.assert_not_called()  # latin lines Groq ko nahi jate
            lines = ["नमस्ते दोस्तों", "plain english", "आज का विषय"]
            g.return_value = {"lines": ["wrong length"]}
            self.assertEqual(worker.to_roman(lines), lines)  # length mismatch -> original
            g.return_value = {"lines": ["namaste dosto", "aaj ka vishay"]}
            self.assertEqual(worker.to_roman(lines), ["namaste dosto", "plain english", "aaj ka vishay"])
            g.side_effect = RuntimeError("boom")
            self.assertEqual(worker.to_roman(lines), lines)  # error -> original
            g.side_effect = None
            g.return_value = {"lines": ["", "x"]}
            self.assertEqual(worker.to_roman(lines), lines)  # khali line -> reject batch
            g.reset_mock()
            g.return_value = {"lines": ["r1"]}
            worker.to_roman(["क", "ख", "ग"], batch=1)
            self.assertEqual(g.call_count, 3)  # batching

    def test_clean_metadata(self):
        m = worker.clean_metadata({"title": '"' + "word " * 40 + '"', "description": "d",
                                   "hashtags": ["a b", "#B", "b", "shorts", "c", "d", "e", "f"], "tags": ["t1", "t1", "#t2"]},
                                  "hook", "some text here")
        self.assertLessEqual(len(m["title"]), 100)
        self.assertEqual(m["hashtags"][-1], "#Shorts")
        self.assertLessEqual(len(m["hashtags"]), 5)
        self.assertEqual(len({h.lower() for h in m["hashtags"]}), len(m["hashtags"]))
        self.assertEqual(m["tags"][:2], ["t1", "t2"])
        empty = worker.clean_metadata(None, "Mera hook", "kuch text yahan hai")
        self.assertEqual(empty["title"], "Mera hook")
        self.assertEqual(empty["hashtags"], ["#Shorts"])
        self.assertTrue(empty["tags"])

    def test_check_models(self):
        class R:
            ok = True
            status_code = 200

            def json(self):
                return {"data": [{"id": "whisper-large-v3-turbo"}, {"id": "other-model"}]}
        with mock.patch.object(worker.requests, "get", return_value=R()):
            with mock.patch.object(worker, "LLM_MODEL", "llama-xyz"):
                with self.assertRaises(RuntimeError) as cm:
                    worker.check_models()
                self.assertIn("other-model", str(cm.exception))
                self.assertIn("llama-xyz", str(cm.exception))
            with mock.patch.object(worker, "LLM_MODEL", "other-model"):
                self.assertIn("other-model", worker.check_models())


class FakeResp:
    def __init__(self, code, body=None, headers=None):
        self.status_code, self._b, self.headers, self.text = code, body or {}, headers or {}, json.dumps(body or {})
        self.ok = code < 400

    def json(self):
        return self._b


class TestGroqRetry(unittest.TestCase):
    def test_retry_after_then_ok(self):
        seq = [FakeResp(429, headers={"retry-after": "2"}), FakeResp(500), FakeResp(200, {"ok": 1})]
        with mock.patch.object(worker.requests, "post", side_effect=seq) as post, \
                mock.patch.object(worker.time, "sleep") as sl:
            self.assertEqual(worker.groq_post("/x", json={}), {"ok": 1})
            self.assertEqual(post.call_count, 3)
            self.assertEqual([c.args[0] for c in sl.call_args_list], [2.0, 10])  # Retry-After, phir backoff 5*2^1

    def test_gives_up(self):
        with mock.patch.object(worker.requests, "post", return_value=FakeResp(429)) as post, \
                mock.patch.object(worker.time, "sleep"):
            with self.assertRaises(RuntimeError):
                worker.groq_post("/x", json={})
            self.assertEqual(post.call_count, 6)

    def test_client_error_no_retry(self):
        with mock.patch.object(worker.requests, "post", return_value=FakeResp(400)) as post:
            with self.assertRaises(RuntimeError):
                worker.groq_post("/x", json={})
            self.assertEqual(post.call_count, 1)


# ---------------------------------------------------------------- ffmpeg tests (DB nahi chahiye)
class TestAudioChunks(Base):
    def test_chunk_offsets_and_transcript(self):
        chunks = worker.extract_audio_chunks(self.drive / "ShortsTool/inbox/test.mp4", self.work)
        self.assertEqual(len(chunks), 3)
        self.assertEqual([round(o) for _, o in chunks], [0, 30, 60])
        segs_ = worker.transcribe_chunks(chunks, "hi")
        starts = [s["start"] for s in segs_]
        self.assertEqual(starts, sorted(starts))
        self.assertGreater(segs_[-1]["end"], 80)
        self.assertLess(segs_[-1]["end"], 91)
        self.assertEqual(self.groq.calls["transcribe"], 3)
        self.assertIn(("timestamp_granularities[]", "word"), self.groq.last_data)
        self.assertTrue(all("words" in x and x["words"] for x in segs_))
        w0 = segs_[-1]["words"][0]
        self.assertGreaterEqual(w0["start"], segs_[-1]["start"] - 0.06)   # chunk offset jud gaya
        self.assertGreater(w0["start"], 60)

    def test_transcribe_without_words_and_400_fallback(self):
        chunks = worker.extract_audio_chunks(self.drive / "ShortsTool/inbox/test.mp4", self.work)
        self.groq.no_words = True
        segs_ = worker.transcribe_chunks(chunks, "hi")
        self.assertTrue(segs_ and all("words" not in x for x in segs_))   # words nahi: segment-timing
        calls = []

        def post(path, **kw):
            calls.append(list(kw["data"]))
            if ("timestamp_granularities[]", "word") in kw["data"]:
                raise RuntimeError("Groq /audio/transcriptions 400: unsupported granularity")
            return {"segments": [{"start": 0, "end": 2, "text": "ek do"}]}
        with mock.patch.object(worker, "groq_post", side_effect=post):
            out = worker.transcribe_chunks(chunks[:2], "hi")
        self.assertEqual(len(out), 2)
        self.assertEqual(len(calls), 3)                                  # 1st fail, retry, phir 2nd chunk seedha
        self.assertNotIn(("timestamp_granularities[]", "word"), calls[-1])

    def test_no_audio_track(self):
        mute = Path(TMP) / "mute.mp4"
        subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                        "testsrc=size=320x240:rate=10", "-t", "2", "-pix_fmt", "yuv420p", str(mute)], check=True)
        with self.assertRaises(RuntimeError):
            worker.extract_audio_chunks(mute, self.work)


# ---------------------------------------------------------------- DB + pipeline tests
@unittest.skipUnless(shutil.which("psql"), "psql nahi mila")
class TestPipeline(Base):
    def setUp(self):
        if not DB_OK:
            self.skipTest("Postgres server nahi mila (TEST_PSQL)")
        super().setUp()

    def run_loop(self):
        worker.worker_loop(exit_when_idle=True, preflight=False)

    def check_outputs(self, jid, layout, n=3):
        job = get_job(jid)
        self.assertEqual(job["status"], "done", job.get("error"))
        out = job["output"]
        self.assertEqual(out["folder"], f"ShortsTool/{jid}")
        shorts = out["shorts"]
        self.assertEqual(len(shorts), n)
        folder = self.drive / "ShortsTool" / jid
        prev_end = -1
        for i, it in enumerate(shorts, 1):
            self.assertEqual(it["index"], i)
            self.assertEqual(it["clip_name"], f"short_{i:02d}")
            self.assertEqual(it["file"], f"ShortsTool/{jid}/short_{i:02d}.mp4")
            for k in ("start", "end", "duration", "hook", "transcript", "title", "description", "hashtags", "tags"):
                self.assertIn(k, it)
            self.assertTrue(it["transcript"].strip() and len(it["transcript"]) <= 3000)  # Full SEO isi se banta hai
            self.assertGreater(it["start"], prev_end)  # time order, overlap nahi
            prev_end = it["end"]
            self.assertIn("#Shorts", it["hashtags"])
            self.assertLessEqual(len(it["hashtags"]), 5)
            mp4 = self.drive / it["file"]
            self.assertTrue(mp4.is_file())
            info = ffprobe_json(mp4)
            v = next(s for s in info["streams"] if s["codec_type"] == "video")
            self.assertEqual((v["width"], v["height"], v["codec_name"]), (1080, 1920, "h264"))
            self.assertTrue(any(s["codec_type"] == "audio" and s["codec_name"] == "aac" for s in info["streams"]))
            self.assertAlmostEqual(float(info["format"]["duration"]), it["duration"], delta=0.8)
            self.assertGreaterEqual(it["duration"], 9.5)
            self.assertLessEqual(it["duration"], 26)
        self.assertEqual(json.loads((folder / "shorts.json").read_text()), shorts)
        with open(folder / "shorts.csv", encoding="utf-8-sig") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(len(rows), n)
        self.assertEqual(rows[0]["file"], shorts[0]["file"])
        self.assertTrue((folder / "transcript.json").is_file())
        self.assertTrue((folder / "picks.json").is_file())
        self.assertEqual(list(folder.glob("*.part")), [])
        self.assertFalse((self.work / jid).exists())  # work dir saaf
        frame = FRAMES / f"{layout}.png"
        subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-ss", "4", "-i",
                        str(self.drive / shorts[0]["file"]), "-frames:v", "1", str(frame)], check=True)
        self.assertTrue(frame.is_file())
        return job

    def test_full_job_blurfit_and_resume(self):
        jid = add_job(layout="blurfit")
        self.run_loop()
        job = self.check_outputs(jid, "blurfit")
        self.assertEqual(job["attempts"], 1)
        self.assertIsNone(job["error"])
        self.assertEqual(job["progress"], "3 Shorts ready")
        self.assertGreater(self.groq.calls["roman"], 0)
        # captions roman: ASS (work dir mein tha, ab saaf) -> transcript Devanagari, lekin transliteration chali

        # --- resume: ek clip hatao, process_job dobara: sirf wahi bane
        folder = self.drive / "ShortsTool" / jid
        (folder / "short_02.mp4").unlink()
        (folder / "short_02.json").unlink()
        calls_before = dict(self.groq.calls)
        psql_out(f"update clip_jobs set status='queued', worker_id=null where id={lit(jid)}")
        claimed = fake_sb_rpc("claim_next_job", {"p_worker": worker.WORKER_ID, "p_stale_minutes": 20,
                                                 "p_max_attempts": 3})[0]
        with mock.patch.object(worker, "render_clip", wraps=worker.render_clip) as rc:
            out = worker.process_job(claimed)
        self.assertEqual(rc.call_count, 1)
        self.assertEqual(self.groq.calls["transcribe"], calls_before["transcribe"])  # transcript dobara nahi
        self.assertEqual(self.groq.calls["pick"], calls_before["pick"])              # picks dobara nahi
        self.assertEqual(len(out["shorts"]), 3)
        self.assertTrue((folder / "short_02.mp4").is_file())

    def test_caption_style_reaches_render(self):
        jid = add_job(caption_style="pill", num_shorts=1)
        seen = {}
        orig = worker.write_ass

        def spy(path, words, st, *a, **k):
            seen["name"], seen["n"] = st["name"], len(words)
            seen["font"] = st["font"]
            return orig(path, words, st, *a, **k)
        with mock.patch.object(worker, "write_ass", side_effect=spy):
            self.run_loop()
        self.assertEqual(get_job(jid)["status"], "done", get_job(jid).get("error"))
        self.assertEqual(seen["name"], "pill")
        self.assertGreater(seen["n"], 5)                 # asli word list, 5-word chunks nahi

    def test_full_job_crop(self):
        jid = add_job(layout="crop", num_shorts=2, caption_script="native", language="hi")
        self.run_loop()
        self.check_outputs(jid, "crop", n=2)
        self.assertEqual(self.groq.calls["roman"], 0)  # native: transliteration nahi

    def test_english_job_skips_roman(self):
        jid = add_job(language="en", num_shorts=2)
        self.run_loop()
        self.assertEqual(get_job(jid)["status"], "done")
        self.assertEqual(self.groq.calls["roman"], 0)

    def test_missing_source_retries_then_fails(self):
        jid = add_job(source_path="ShortsTool/inbox/nahi_hai.mp4")
        before_claim = []
        real_rpc = worker.sb_rpc

        def spy(fn, payload):
            if fn == "claim_next_job":
                before_claim.append(get_job(jid)["status"])
            return real_rpc(fn, payload)
        with mock.patch.object(worker, "sb_rpc", spy):
            self.run_loop()
        job = get_job(jid)
        self.assertEqual(job["status"], "failed")
        self.assertEqual(job["attempts"], 3)
        self.assertIn("FileNotFoundError", job["error"])
        self.assertEqual(before_claim, ["queued", "queued", "queued", "failed"])  # queued -> queued -> queued -> failed

    def test_transient_failure_then_success(self):
        jid = add_job(num_shorts=2)
        real = worker.pick_candidates
        state = {"n": 0}

        def flaky(*a, **k):
            state["n"] += 1
            if state["n"] == 1:
                raise RuntimeError("Groq down")
            return real(*a, **k)
        with mock.patch.object(worker, "pick_candidates", flaky):
            self.run_loop()
        job = get_job(jid)
        self.assertEqual(job["status"], "done", job["error"])
        self.assertEqual(job["attempts"], 2)
        self.assertEqual(self.groq.calls["transcribe"], 3)  # transcript resume hua (dobara nahi bana)

    def test_lease_lost_in_process_job(self):
        jid = add_job()
        claimed = fake_sb_rpc("claim_next_job", {"p_worker": worker.WORKER_ID, "p_stale_minutes": 20,
                                                 "p_max_attempts": 3})[0]
        psql_out(f"update clip_jobs set worker_id='other-worker' where id={lit(jid)}")
        with self.assertRaises(worker.LeaseLost):
            worker.process_job(claimed)
        self.assertEqual(self.groq.calls["transcribe"], 0)

    def test_lease_lost_in_loop_leaves_row_alone(self):
        jid = add_job()

        def lose(job):
            psql_out(f"update clip_jobs set worker_id='other-worker' where id={lit(job['id'])}")
            raise worker.LeaseLost("x")
        with mock.patch.object(worker, "process_job", lose):
            self.run_loop()
        job = get_job(jid)
        self.assertEqual((job["status"], job["worker_id"]), ("processing", "other-worker"))

    def test_keyboard_interrupt_requeues_without_burning_attempt(self):
        jid = add_job()
        with mock.patch.object(worker, "process_job", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.run_loop()
        job = get_job(jid)
        self.assertEqual((job["status"], job["attempts"], job["worker_id"]), ("queued", 0, None))

    def test_heartbeat_written(self):
        add_job(source_path="x/missing.mp4")
        self.run_loop()
        n = psql_out(f"select count(*) from worker_heartbeat where worker_id={lit(worker.WORKER_ID)}")
        self.assertEqual(n, "1")

    def test_stale_job_requeued_by_claim(self):
        jid = add_job()
        fake_sb_rpc("claim_next_job", {"p_worker": "dead-worker", "p_stale_minutes": 20, "p_max_attempts": 3})
        psql_out(f"update clip_jobs set locked_at = now() - interval '30 minutes' where id={lit(jid)}")
        self.run_loop()  # ye worker stale job ko wapas leke poora karta hai
        job = get_job(jid)
        self.assertEqual(job["status"], "done", job["error"])
        self.assertEqual(job["attempts"], 2)


if __name__ == "__main__":
    unittest.main()
