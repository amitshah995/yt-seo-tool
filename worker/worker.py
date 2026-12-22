# %% [markdown]
# ## 1. Setup aur config
# Models ke naam neeche editable hain. Groq naam badal de to `check_models()` saaf error dega.

# %%
import os, sys, re, json, csv, time, math, shutil, subprocess, traceback, uuid, socket
from datetime import datetime, timezone
from pathlib import Path

import requests

try:  # Colab ke andar
    from google.colab import userdata, drive as colab_drive
    IN_COLAB = True
except Exception:  # local test / VPS
    IN_COLAB = False


def secret(name, default=None):
    """Colab Secrets se, warna environment variable se."""
    if IN_COLAB:
        try:
            v = userdata.get(name)
            if v:
                return v
        except Exception:
            pass
    return os.environ.get(name, default)


SUPABASE_URL = (secret("SUPABASE_URL") or "").rstrip("/")
SUPABASE_KEY = (secret("SUPABASE_SERVICE_KEY") or "").strip() or None
GROQ_API_KEY = secret("GROQ_API_KEY")

# Groq ke model ids (badal sakte ho; startup par check hota hai)
WHISPER_MODEL = "whisper-large-v3-turbo"
LLM_MODEL = secret("LLM_MODEL") or "openai/gpt-oss-120b"   # Colab Secret LLM_MODEL se badal sakte ho

POLL_SECONDS = 30        # queue kitni der baad dobara dekhe
MAX_ATTEMPTS = 3         # ek job max itni baar try hogi
STALE_MINUTES = 20       # itni der update nahi aaya to job wapas queue mein
CHUNK_SECONDS = 600      # audio 10-10 minute ke tukdon mein (Groq 25MB limit)
WINDOW_SECONDS = 600     # moment-picking 10-10 minute ki window par
MIN_CLIP, MAX_CLIP = 20, 75   # Short ki length (seconds)
SELECT_GAP = 1.0         # do clips ke beech kam se kam gap (seconds)

DRIVE_ROOT = os.environ.get("DRIVE_ROOT", "/content/drive/MyDrive")
WORK_ROOT = os.environ.get("WORK_ROOT", "/content/work")
WORKER_ID = f"colab-{socket.gethostname()}-{uuid.uuid4().hex[:6]}"

GROQ_BASE = "https://api.groq.com/openai/v1"
DEVANAGARI = re.compile(r"[\u0900-\u097F]")


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def run(cmd, cwd=None):
    """Command chalao; fail ho to stderr ka akhri hissa error mein."""
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"{cmd[0]} fail: {(r.stderr or r.stdout)[-800:]}")
    return r.stdout


def probe_duration(path):
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)])
    return float(out.strip())


def write_json(path, obj):
    path = Path(path)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def parse_json(text):
    """Model kabhi JSON ke aage-peeche text likh deta hai: pehla poora {...} object lo."""
    try:
        return json.loads(text)
    except Exception:
        pass
    start = text.find("{")
    depth, in_str = 0, False
    i = start
    while start >= 0 and i < len(text):
        c = text[i]
        if in_str:
            if c == "\\":
                i += 1
            elif c == '"':
                in_str = False
        elif c == '"':
            in_str = True
        elif c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return json.loads(text[start:i + 1])
        i += 1
    raise ValueError("AI ka jawab JSON nahi tha")


# %% [markdown]
# ## 2. Supabase (queue) aur Groq helpers

# %%
class LeaseLost(Exception):
    """Job ka lease chala gaya (kisi aur worker ne le li). Kaam turant chhod do."""


def _sb_headers(extra=None):
    h = {"apikey": SUPABASE_KEY, "Content-Type": "application/json"}
    if not (SUPABASE_KEY or "").startswith("sb_"):  # naye sb_secret_ keys JWT nahi hain: sirf apikey header
        h["Authorization"] = f"Bearer {SUPABASE_KEY}"
    if extra:
        h.update(extra)
    return h


def _http(method, url, retries=4, **kw):
    last = None
    for i in range(retries):
        try:
            r = requests.request(method, url, timeout=60, **kw)
            if r.status_code != 429 and r.status_code < 500:
                return r
            last = f"HTTP {r.status_code}: {r.text[:200]}"
        except requests.RequestException as e:
            last = str(e)
        time.sleep(min(30, 2 * 2 ** i))
    raise RuntimeError(f"Network/server error {retries} koshish ke baad: {last}")


def sb_rpc(fn, payload):
    r = _http("POST", f"{SUPABASE_URL}/rest/v1/rpc/{fn}", headers=_sb_headers(), json=payload)
    if not r.ok:
        raise RuntimeError(f"Supabase rpc {fn}: {r.status_code} {r.text[:300]}")
    return r.json()


def sb_patch(table, match, data):
    params = {k: f"eq.{v}" for k, v in match.items()}
    r = _http("PATCH", f"{SUPABASE_URL}/rest/v1/{table}", headers=_sb_headers({"Prefer": "return=minimal"}),
              params=params, json=data)
    if not r.ok:
        raise RuntimeError(f"Supabase patch {table}: {r.status_code} {r.text[:300]}")


def sb_upsert(table, row, on_conflict):
    r = _http("POST", f"{SUPABASE_URL}/rest/v1/{table}",
              headers=_sb_headers({"Prefer": "resolution=merge-duplicates,return=minimal"}),
              params={"on_conflict": on_conflict}, json=row)
    if not r.ok:
        raise RuntimeError(f"Supabase upsert {table}: {r.status_code} {r.text[:300]}")


def idle_heartbeat(state="idle"):
    try:
        sb_upsert("worker_heartbeat", {"worker_id": WORKER_ID, "last_seen": now_iso(), "info": {"state": state}},
                  "worker_id")
    except Exception as e:
        print("heartbeat fail (ignore):", e)


def touch(job, msg=None):
    """Lease badhao + heartbeat + progress. False aaye to LeaseLost."""
    ok = sb_rpc("touch_job", {"p_id": job["id"], "p_worker": WORKER_ID, "p_progress": msg})
    if ok is False:
        raise LeaseLost(f"job {job['id']} ka lease chala gaya")
    if msg:
        print(f"[{job['id'][:8]}] {msg}")


def groq_post(path, **kw):
    """Groq call; 429/5xx par Retry-After (ya backoff) ke saath dobara."""
    last = ""
    for i in range(6):
        r = requests.post(GROQ_BASE + path, headers={"Authorization": f"Bearer {GROQ_API_KEY}"}, timeout=300, **kw)
        if r.status_code == 429 or r.status_code >= 500:
            last = f"HTTP {r.status_code}: {r.text[:200]}"
            try:
                wait = float(r.headers.get("retry-after"))
            except (TypeError, ValueError):
                wait = min(60, 5 * 2 ** i)
            time.sleep(min(wait, 120))
            continue
        if not r.ok:
            raise RuntimeError(f"Groq {path} {r.status_code}: {r.text[:300]}")
        return r.json()
    raise RuntimeError(f"Groq {path}: rate limit/server error, 6 koshish ke baad bhi nahi hua. Last: {last}")


def groq_chat_json(system, user, max_tokens=1500, temperature=0.3):
    body = {
        "model": LLM_MODEL,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "temperature": temperature,
        "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
    }
    if "gpt-oss" in LLM_MODEL:  # reasoning model: sochne ke tokens bhi max_tokens mein ginte hain
        body["reasoning_effort"] = "low"
        body["max_tokens"] = max_tokens + 2000
    res = groq_post("/chat/completions", json=body)
    content = (res["choices"][0]["message"].get("content") or "").strip()
    if not content:
        raise RuntimeError("AI ka jawab khali aaya (max_tokens kam pad gaye?)")
    return parse_json(content)


def check_models():
    r = requests.get(GROQ_BASE + "/models", headers={"Authorization": f"Bearer {GROQ_API_KEY}"}, timeout=30)
    if not r.ok:
        raise RuntimeError(f"Groq models list nahi mili ({r.status_code}). GROQ_API_KEY check karein.")
    ids = sorted(m["id"] for m in r.json().get("data", []))
    missing = [m for m in (WHISPER_MODEL, LLM_MODEL) if m not in ids]
    if missing:
        raise RuntimeError(f"Ye model Groq par nahi mile: {missing}. Worker.py ke upar WHISPER_MODEL/LLM_MODEL "
                           f"badlo. Available ids: {ids}")
    return ids


# %% [markdown]
# ## 3. Audio -> transcript

# %%
def extract_audio_chunks(video, workdir, chunk_sec=None):
    """Video se mono 16k mp3 (32k bitrate) ke tukde. Return [(path, offset_seconds)]."""
    chunk_sec = chunk_sec or CHUNK_SECONDS
    d = Path(workdir) / "audio"
    d.mkdir(parents=True, exist_ok=True)
    for f in d.glob("chunk_*.mp3"):
        f.unlink()
    try:
        run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(video), "-vn", "-ac", "1", "-ar", "16000",
             "-c:a", "libmp3lame", "-b:a", "32k", "-f", "segment", "-segment_time", str(chunk_sec),
             "-reset_timestamps", "1", str(d / "chunk_%03d.mp3")])
    except RuntimeError as e:
        raise RuntimeError(f"Video se audio nahi nikla (audio track hai?): {e}")
    files = sorted(d.glob("chunk_*.mp3"))
    if not files:
        raise RuntimeError("Video mein audio nahi mila")
    out, offset = [], 0.0
    for f in files:  # asli lambai jod kar offset: drift nahi
        dur = probe_duration(f)
        if dur >= 1.0:  # bahut chhota aakhri tukda (encoder padding) Groq ko mat bhejo: "audio too short" error
            out.append((f, offset))
        offset += dur
    if not out:
        raise RuntimeError("Video mein bolne layak audio nahi mila")
    return out


def transcribe_chunks(chunks, language, on_progress=None):
    """Har segment {start,end,text,words?}. words = Groq ke word timestamps (captions ke liye); na mile to segment
    bina words ka rehta hai aur captions text se barabar-barabar time baant leti hain. transcript.json list hi rehti hai."""
    segs = []
    want_words = True
    for n, (path, offset) in enumerate(chunks, 1):
        data = [("model", WHISPER_MODEL), ("response_format", "verbose_json"), ("temperature", "0"),
                ("timestamp_granularities[]", "segment")]
        if want_words:
            data.append(("timestamp_granularities[]", "word"))
        if language and language != "auto":
            data.append(("language", language))
        files = {"file": (Path(path).name, Path(path).read_bytes())}
        try:
            res = groq_post("/audio/transcriptions", files=files, data=data)
        except RuntimeError as e:
            if not want_words or " 400" not in str(e):
                raise
            print("Groq ne word timestamps nahi liye, segment-timing par chal raha hoon:", str(e)[:150])
            want_words = False
            data = [d for d in data if d[1] != "word"]
            res = groq_post("/audio/transcriptions", files=files, data=data)
        words = [{"word": str(w.get("word", "")).strip(), "start": round(float(w["start"]) + offset, 3),
                  "end": round(float(w["end"]) + offset, 3)}
                 for w in (res.get("words") or []) if str(w.get("word", "")).strip()]
        for s in res.get("segments", []):
            text = (s.get("text") or "").strip()
            if not text or (s.get("no_speech_prob") or 0) > 0.9:
                continue
            st, en = round(float(s["start"]) + offset, 2), round(float(s["end"]) + offset, 2)
            seg = {"start": st, "end": en, "text": text}
            sw = [w for w in words if st - 0.05 <= (w["start"] + w["end"]) / 2 <= en + 0.05]
            if sw:
                seg["words"] = sw
            segs.append(seg)
        if on_progress:
            on_progress(n, len(chunks))
    segs.sort(key=lambda s: s["start"])
    return segs


# %% [markdown]
# ## 4. Moments chunna (AI) aur boundaries snap karna

# %%
def snap(segments, start, end, min_len=None, max_len=None):
    """AI ke (start,end) ko segment boundaries par lao. Length [min_len, max_len] mein. Na ban sake to None."""
    min_len = MIN_CLIP if min_len is None else min_len
    max_len = MAX_CLIP if max_len is None else max_len
    if not segments or end <= start:
        return None
    first = next((i for i, s in enumerate(segments) if s["end"] > start), None)
    if first is None:
        return None
    last = None
    for i, s in enumerate(segments):
        if s["start"] < end:
            last = i
    if last is None or last < first:
        return None
    a = segments[first]["start"]
    while last > first and segments[last]["end"] - a > max_len:
        last -= 1
    if segments[last]["end"] - a > max_len:
        return None
    while segments[last]["end"] - a < min_len and last + 1 < len(segments) \
            and segments[last + 1]["end"] - a <= max_len:
        last += 1
    b = segments[last]["end"]
    if b - a < min_len:
        return None
    return (max(0.0, a - 0.15), b + 0.25)


def select_top(cands, n, gap=None):
    """Score ke hisaab se top n, bina overlap ke; time order mein."""
    gap = SELECT_GAP if gap is None else gap
    chosen = []
    for c in sorted(cands, key=lambda x: -x["score"]):
        if all(c["end"] <= x["start"] - gap or c["start"] >= x["end"] + gap for x in chosen):
            chosen.append(c)
        if len(chosen) == n:
            break
    return sorted(chosen, key=lambda x: x["start"])


def group_windows(segments, size=None):
    size = size or WINDOW_SECONDS
    groups = {}
    for s in segments:
        groups.setdefault(int(s["start"] // size), []).append(s)
    return [groups[k] for k in sorted(groups)]


PICK_SYSTEM = (
    "You are a short-form video editor choosing the best self-contained moments from a podcast or interview "
    "transcript for YouTube Shorts. Reply with JSON only."
)


def pick_candidates(segments, n, brand_rules="", on_progress=None):
    wins = group_windows(segments)
    per = max(2, min(8, math.ceil(n * 1.6 / max(1, len(wins)))))
    cands, errors = [], 0
    for wi, w in enumerate(wins, 1):
        text = "\n".join(f"[{int(s['start'])}] {s['text']}" for s in w)
        user = (
            f"Transcript (each line starts with its start time in seconds):\n{text}\n\n"
            f"Pick up to {per} moments that work as standalone Shorts.\n"
            f"Rules: each moment {MIN_CLIP + 5}-{MAX_CLIP - 15} seconds (never shorter than {MIN_CLIP} or longer than "
            f"{MAX_CLIP}); starts at the beginning of a thought and ends when it finishes; strong hook in the first "
            "seconds; no intros, outros, ads or small talk; use the bracketed seconds for start and end.\n"
            + (f"Brand rules (skip anything that would break them): {brand_rules}\n" if brand_rules else "")
            + 'Return JSON: {"clips":[{"start":<sec>,"end":<sec>,"score":<1-10 viral potential>,"hook":"<6-12 word hook>"}]}'
        )
        try:
            out = groq_chat_json(PICK_SYSTEM, user, max_tokens=900)
        except Exception as e:
            errors += 1
            print(f"window {wi}/{len(wins)} fail: {e}")
            continue
        for c in out.get("clips", []) if isinstance(out, dict) else []:
            try:
                st, en, sc = float(c["start"]), float(c["end"]), float(c.get("score", 5))
            except (KeyError, TypeError, ValueError):
                continue
            sn = snap(segments, st, en)
            if sn:
                cands.append({"start": round(sn[0], 2), "end": round(sn[1], 2), "score": sc,
                              "hook": str(c.get("hook", ""))[:140]})
        if on_progress:
            on_progress(wi, len(wins))
    if not cands and errors:
        raise RuntimeError("AI se moments nahi mile (Groq error). Thodi der baad dobara try hoga.")
    return cands


# %% [markdown]
# ## 5. Captions (word-by-word highlight, ASS) aur clip render
# Caption ka tarika OpenShorts (github.com/mutonby/openshorts, Copyright (c) 2024 OpenShorts, MIT License) ke
# `subtitles.py` se adapt kiya gaya hai (poora license text: `THIRD_PARTY_NOTICES.md`):
# har shabd ka alag event, bolte waqt shabd highlight (pop / box / reveal). License text: `THIRD_PARTY_NOTICES.md`.
# Fonts: Montserrat ExtraBold aur Archivo Black (SIL OFL), `worker/fonts/` mein.

# %%
FONTS_DIR = os.environ.get("FONTS_DIR") or ("/content/fonts" if IN_COLAB else str(Path(__file__).resolve().parent / "fonts"))

_BASE_STYLE = {"font": "Montserrat ExtraBold", "bold": 1, "size": 96, "color": "#FFFFFF", "hl": "#FFE500", "outline": 7,
               "shadow": 2, "effect": "pop", "upper": True, "reveal": False, "base": 1.0, "max_words": 3,
               "max_dur": 1.8, "margin_v": 520}
CAPTION_STYLES = {
    "default": dict(_BASE_STYLE),
    # shabd bolte hi aate hain, active shabd peela + pop
    "hormozi": {**_BASE_STYLE, "size": 104, "outline": 9, "shadow": 3, "reveal": True},
    # active shabd ke peeche rangeen box (CapCut / Submagic jaisa)
    "pill": {**_BASE_STYLE, "hl": "#7C3AED", "effect": "highlight", "outline": 5, "size": 96},
    "lime": {**_BASE_STYLE, "hl": "#A3FF12", "effect": "highlight", "outline": 5, "size": 96},
    # ek samay mein ek bada shabd
    "oneword": {**_BASE_STYLE, "font": "Archivo Black", "bold": 0, "size": 170, "hl": "#FFFFFF", "outline": 10,
                "shadow": 3, "max_words": 1, "max_dur": 2.5},
    # bina outline, halki shadow, sentence case, na bole hue shabd dhundhle
    "clean": {**_BASE_STYLE, "size": 84, "hl": "#FFFFFF", "outline": 0, "shadow": 5, "effect": "none",
              "upper": False, "base": 0.7, "max_words": 4, "max_dur": 2.2},
}
CAPTION_FONT_FILES = {"Montserrat ExtraBold": "Montserrat-ExtraBold.ttf", "Archivo Black": "ArchivoBlack-Regular.ttf"}
NATIVE_FONTS = {"hi": "Lohit Devanagari", "mr": "Lohit Devanagari", "ne": "Lohit Devanagari"}
CAPTION_MAX_WIDTH = 960   # 1080 wide frame mein dono taraf 60px margin
SENT_END = re.compile(r"[.!?\u0964]+[\"')\]]*$")


def caption_style_for(job):
    """Job ke caption_style (default hormozi) se style dict. 'Original script' + Hindi => Devanagari font."""
    name = str(job.get("caption_style") or "hormozi").lower()
    if name not in CAPTION_STYLES:
        name = "hormozi"
    st = dict(CAPTION_STYLES[name])
    st["name"] = name
    if job.get("caption_script") != "roman" and job.get("language") in NATIVE_FONTS:
        st.update(font=NATIVE_FONTS[job["language"]], upper=False, bold=1)
    return st


# ---- words (timing ke saath)
def seg_words(seg):
    """Segment ke words. Groq ne word timestamps diye hon to wahi, warna text se barabar-barabar (lambai ke hisaab se)."""
    ws = seg.get("words")
    if ws:
        return [{"word": str(w["word"]).strip(), "start": float(w["start"]), "end": float(w["end"])}
                for w in ws if str(w.get("word", "")).strip()]
    toks = seg["text"].split()
    if not toks:
        return []
    total = sum(len(t) + 1 for t in toks)
    t, out, dur = seg["start"], [], seg["end"] - seg["start"]
    for tok in toks:
        d = dur * (len(tok) + 1) / total
        out.append({"word": tok, "start": t, "end": t + d})
        t += d
    return out


def clip_words(segments, start, end):
    """[start,end] ke andar ke words, clip-relative time (0 se), sorted aur sanitized."""
    dur = end - start
    out = []
    for si, s in enumerate(segments):
        if s["end"] <= start or s["start"] >= end:
            continue
        for w in seg_words(s):
            if start <= (w["start"] + w["end"]) / 2 <= end:
                a = max(0.0, w["start"] - start)
                b = min(dur, max(w["end"], w["start"] + 0.05) - start)
                out.append({"word": w["word"], "start": round(a, 3), "end": round(max(b, a + 0.05), 3), "seg": si})
    out.sort(key=lambda x: x["start"])
    prev = 0.0
    for w in out:  # time peeche na jaye
        w["start"] = max(w["start"], prev)
        w["end"] = max(w["end"], w["start"] + 0.05)
        prev = w["start"]
    return out


# ---- width measure (PIL) aur blocks
_FONT_CACHE = {}


def _pil_font(name, px):
    fn = CAPTION_FONT_FILES.get(name)
    if not fn:
        return None
    key = (name, px)
    if key not in _FONT_CACHE:
        try:
            from PIL import ImageFont
            _FONT_CACHE[key] = ImageFont.truetype(str(Path(FONTS_DIR) / fn), px)
        except Exception:
            _FONT_CACHE[key] = None
    return _FONT_CACHE[key]


def text_width(text, st):
    """1080 wide frame mein is text ki pixel width. ASS Fontsize = cell height (ascent+descent). Font na mile to andaaza."""
    px = st["size"]
    f = _pil_font(st["font"], px)
    if f is None:
        return len(text) * px * 0.62
    a, d = f.getmetrics()
    return f.getlength(text) * px / max(1, a + d)


def ass_escape(t):
    return t.replace("\\", "").replace("{", "(").replace("}", ")").replace("\r", " ").replace("\n", " ").strip()


def group_blocks(words, st):
    """Words ko ek-line ke blocks mein: max words, width, duration, vaakya ka ant, lamba gap."""
    budget = CAPTION_MAX_WIDTH * (0.9 if st["effect"] == "pop" else 1.0)
    blocks, cur = [], []
    for w in words:
        if cur:
            joined = " ".join(x["text"] for x in cur + [w])
            if (len(cur) >= st["max_words"] or text_width(joined, st) > budget
                    or w["end"] - cur[0]["start"] > st["max_dur"] or SENT_END.search(cur[-1]["text"])
                    or w["start"] - cur[-1]["end"] > 0.8):
                blocks.append(cur)
                cur = []
        cur.append(w)
    if cur:
        blocks.append(cur)
    return blocks


# ---- ASS
def ass_time(t):
    cs = max(0, int(round(t * 100)))  # pehle centisecond mein round: 59.999 -> "1:00.00", "60.00" nahi
    h, rem = divmod(cs, 360000)
    m, rem = divmod(rem, 6000)
    return f"{h}:{m:02d}:{rem // 100:02d}.{rem % 100:02d}"


def _rgb(hex_color, fallback="FFFFFF"):
    h = hex_color.lstrip("#")
    if not re.fullmatch(r"[0-9A-Fa-f]{6}", h):
        h = fallback
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def ass_style_color(hex_color, op=1.0, alpha=0):
    r, g, b = (int(c * op) for c in _rgb(hex_color))
    return f"&H{alpha:02X}{b:02X}{g:02X}{r:02X}"


def ass_inline_color(hex_color):
    r, g, b = _rgb(hex_color)
    return f"&H{b:02X}{g:02X}{r:02X}&"


def write_ass(path, words, st, w=1080, h=1920):
    """Word-highlight ASS file likho. words: [{'word','start','end'}] clip-relative. Return events ki ginti."""
    ws = []
    for x in words:
        txt = ass_escape(x["word"])
        if txt:
            ws.append({**x, "text": txt.upper() if st["upper"] else txt})
    blocks = group_blocks(ws, st)
    size, font, mv = st["size"], st["font"], st["margin_v"]
    base = ass_style_color(st["color"], st["base"])
    outline_w = st["outline"]
    box = st["effect"] == "highlight"
    active_style = ""
    if box:
        r, g, b = _rgb(st["hl"])
        on_box = "#000000" if (0.299 * r + 0.587 * g + 0.114 * b) > 153 else st["color"]
        pad = max(6, round(size * 0.12))
        active_style = (f"Style: Active,{font},{size},{ass_style_color(on_box)},{ass_style_color(on_box)},"
                        f"{ass_style_color(st['hl'])},{ass_style_color(st['hl'])},{st['bold']},0,0,0,100,100,0,0,3,{pad},0,"
                        f"2,60,60,{mv},1\n")
    head = (
        "[Script Info]\nScriptType: v4.00+\n"
        f"PlayResX: {w}\nPlayResY: {h}\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, "
        "Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, "
        "MarginR, MarginV, Encoding\n"
        f"Style: Default,{font},{size},{base},{base},&H00000000,&H80000000,{st['bold']},0,0,0,100,100,0,0,1,"
        f"{outline_w},{st['shadow']},2,60,60,{mv},1\n"
        f"{active_style}\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    hl = ass_inline_color(st["hl"])
    if st["effect"] == "pop":
        active = f"{{\\c{hl}\\fscx90\\fscy90\\t(0,110,\\fscx108\\fscy108)}}"
    elif box:
        active = "{\\rActive}"
    else:
        active = f"{{\\c{hl}}}"
    events = []
    for bi, block in enumerate(blocks):
        nxt = blocks[bi + 1][0]["start"] if bi + 1 < len(blocks) else None
        block_end = block[-1]["end"] + 0.25
        if nxt is not None:
            block_end = min(block_end, nxt)
        block_end = max(block_end, block[-1]["start"] + 0.1)
        squeeze = ""
        if len(block) == 1:  # akela shabd frame se chauda ho to chhota karo
            wide = text_width(block[0]["text"], st)
            if wide > CAPTION_MAX_WIDTH:
                pct = max(40, int(100 * CAPTION_MAX_WIDTH / wide))
                squeeze = f"{{\\c{hl}\\fscx{pct}\\fscy{pct}}}"
        for i, wd in enumerate(block):
            ev_start = wd["start"]
            ev_end = block[i + 1]["start"] if i < len(block) - 1 else block_end
            if ev_end <= ev_start + 0.01:
                continue
            parts = []
            for j, other in enumerate(block):
                if j == i:
                    parts.append(f"{squeeze or active}{other['text']}{{\\r}}")
                elif st["reveal"] and j > i:
                    parts.append(f"{{\\alpha&HFF&}}{other['text']}{{\\r}}")
                else:
                    parts.append(other["text"])
            events.append(f"Dialogue: 0,{ass_time(ev_start)},{ass_time(ev_end)},Default,,0,0,0,,{' '.join(parts)}")
    Path(path).write_text(head + "\n".join(events) + ("\n" if events else ""), encoding="utf-8")
    return len(events)


def to_roman(lines, batch=40):
    """Devanagari lines ko Hinglish (roman) mein. Galat length/error par original wapas."""
    idx = [i for i, l in enumerate(lines) if DEVANAGARI.search(l)]
    out = list(lines)
    system = ("Transliterate Hindi written in Devanagari into natural Hinglish in Roman letters, the way Indians type "
              "on WhatsApp. Keep English words as they are. Do not translate. Return exactly one output line per "
              'input line, in the same order, as JSON {"lines":[...]}.')
    for b in range(0, len(idx), batch):
        part = idx[b:b + batch]
        payload = [lines[i] for i in part]
        try:
            res = groq_chat_json(system, json.dumps({"lines": payload}, ensure_ascii=False), max_tokens=2500,
                                 temperature=0)
            got = res.get("lines") if isinstance(res, dict) else None
        except Exception as e:
            print("transliteration fail (original rakha):", e)
            continue
        if isinstance(got, list) and len(got) == len(payload) and all(isinstance(x, str) and x.strip() for x in got):
            for i, t in zip(part, got):
                out[i] = t.strip()
        else:
            print("transliteration length mismatch (original rakha)")
    return out


def romanize_words(words):
    """Devanagari words ko Hinglish mein. Segment ke hisaab se poori line transliterate hoti hai (context achha), phir
    shabd-ginti match ho to har shabd apne time par; na ho to us segment ke time mein tokens barabar baant diye."""
    groups = {}
    for w in words:
        groups.setdefault(w.get("seg"), []).append(w)
    keys = [k for k, g in groups.items() if any(DEVANAGARI.search(x["word"]) for x in g)]
    if not keys:
        return words
    lines = [" ".join(x["word"] for x in groups[k]) for k in keys]
    romans = to_roman(lines)
    repl = {}
    for k, line in zip(keys, romans):
        g = groups[k]
        toks = line.split()
        if len(toks) == len(g):
            for x, t in zip(g, toks):
                repl[id(x)] = [{**x, "word": t}]
        elif toks:
            a, b = g[0]["start"], g[-1]["end"]
            total = sum(len(t) + 1 for t in toks)
            t0, new = a, []
            for t in toks:
                d = (b - a) * (len(t) + 1) / total
                new.append({**g[0], "word": t, "start": round(t0, 3), "end": round(t0 + d, 3)})
                t0 += d
            repl[id(g[0])] = new
            for x in g[1:]:
                repl[id(x)] = []
    out = []
    for w in words:
        out.extend(repl.get(id(w), [w]))
    return out


def stage_fonts(work):
    """Fonts ko work folder mein copy karo, taaki ffmpeg `ass=...:fontsdir=fonts` relative path se chale (escaping nahi)."""
    src = Path(FONTS_DIR)
    if not src.is_dir():
        return None
    dst = Path(work) / "fonts"
    dst.mkdir(exist_ok=True)
    for f in src.glob("*.ttf"):
        if not (dst / f.name).exists():
            shutil.copyfile(f, dst / f.name)
    return "fonts"


def install_embedded_fonts():
    """Notebook mein fonts base64 zip ke roop mein aate hain (EMBEDDED_FONTS_B64): Colab mein unhe FONTS_DIR mein kholo."""
    b64 = globals().get("EMBEDDED_FONTS_B64")
    if not b64 or any(Path(FONTS_DIR).glob("*.ttf")):
        return
    import base64, io, zipfile
    Path(FONTS_DIR).mkdir(parents=True, exist_ok=True)
    zipfile.ZipFile(io.BytesIO(base64.b64decode(b64))).extractall(FONTS_DIR)


def render_clip(src, start, end, ass_name, out_path, layout, cwd, fontsdir=None):
    """9:16 (1080x1920) clip. ffmpeg cwd=work dir, taaki ass file ka naam bina escape ke chale."""
    dur = max(0.5, end - start)
    ass = f"ass={ass_name}" + (f":fontsdir={fontsdir}" if fontsdir else "")
    if layout == "crop":
        vf = ["-vf", f"scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,{ass}"]
    else:  # blurfit: chhota blur background + beech mein poora video
        fc = ("[0:v]split=2[bg][fg];"
              "[bg]scale=108:192:force_original_aspect_ratio=increase,crop=108:192,boxblur=3:2,"
              "scale=1080:1920,setsar=1[b];"
              "[fg]scale=1080:1920:force_original_aspect_ratio=decrease,setsar=1[f];"
              f"[b][f]overlay=(W-w)/2:(H-h)/2,{ass}[v]")
        vf = ["-filter_complex", fc, "-map", "[v]", "-map", "0:a?"]
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-ss", f"{start:.2f}", "-i", str(src),
         "-t", f"{dur:.2f}", *vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
         "-r", "30", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(out_path)], cwd=str(cwd))


# %% [markdown]
# ## 6. SEO metadata (title, description, hashtags, tags) har Short ke liye

# %%
def _clean_tag(t):
    t = re.sub(r"[^\w]+", "", str(t).strip().lstrip("#"), flags=re.UNICODE)
    return t


def clean_metadata(out, hook, clip_text):
    out = out if isinstance(out, dict) else {}
    fallback_title = (hook or " ".join(clip_text.split()[:8])).strip() or "Short"
    title = str(out.get("title") or fallback_title).strip().strip('"\'')
    if len(title) > 100:
        title = title[:97].rsplit(" ", 1)[0] + "..."
    desc = str(out.get("description") or hook or " ".join(clip_text.split()[:30])).strip()[:800]

    tags_raw = out.get("hashtags") if isinstance(out.get("hashtags"), list) else []
    seen, hashtags = set(), []
    for h in tags_raw:
        c = _clean_tag(h)
        if c and c.lower() not in seen and c.lower() != "shorts":
            seen.add(c.lower())
            hashtags.append("#" + c)
    hashtags = hashtags[:4] + ["#Shorts"]

    kw_raw = out.get("tags") if isinstance(out.get("tags"), list) else []
    kws, seen, total = [], set(), 0
    for k in kw_raw:
        k = str(k).strip().lstrip("#").strip()
        if not k or k.lower() in seen or total + len(k) + 1 > 450:
            continue
        seen.add(k.lower())
        kws.append(k)
        total += len(k) + 1
    if len(kws) < 3:  # AI ne tags nahi diye: title ke shabd
        for wd in re.findall(r"\w{4,}", title, flags=re.UNICODE):
            if wd.lower() not in seen:
                seen.add(wd.lower())
                kws.append(wd)
    return {"title": title, "description": desc, "hashtags": hashtags, "tags": kws[:12]}


def make_metadata(clip_text, job, hook):
    roman = job.get("caption_script") == "roman" and job.get("language") != "en"
    lang_rule = ("Write title and description in Hinglish (Hindi in Roman letters, like Indians type on WhatsApp); "
                 "keep English words as they are; never use Devanagari." if roman
                 else "Write in the same language and script as the transcript.")
    system = "You write YouTube Shorts metadata. Reply with JSON only."
    user = (
        f"Transcript of the Short:\n{clip_text[:3500]}\n\n"
        f"Brand: {job.get('brand') or '-'}\n"
        + (f"Brand rules (must follow, never claim anything they forbid): {job['brand_rules']}\n"
           if job.get("brand_rules") else "")
        + f"{lang_rule}\n"
        "Rules: title max 60 characters, main topic words first, honest, no clickbait lies. Description: 2-3 short "
        "lines, ends with a question or call to action, no hashtags inside it. 3-5 hashtags (include #Shorts). "
        "8-12 search tags. Use ONLY facts from the transcript: never invent facts, prices, results, guarantees or "
        "medical claims.\n"
        'Return JSON: {"title":"","description":"","hashtags":[],"tags":[]}'
    )
    try:
        out = groq_chat_json(system, user, max_tokens=900)
    except Exception as e:
        print("metadata fail (fallback):", e)
        out = {}
    return clean_metadata(out, hook, clip_text)


# %% [markdown]
# ## 7. Ek job ka poora kaam

# %%
def process_job(job):
    jid = job["id"]
    work = Path(WORK_ROOT) / jid
    work.mkdir(parents=True, exist_ok=True)
    out_dir = Path(DRIVE_ROOT) / job["project"] / jid
    out_dir.mkdir(parents=True, exist_ok=True)
    src_drive = Path(DRIVE_ROOT) / job["source_path"]
    if not src_drive.is_file():
        raise FileNotFoundError(f"Video Drive mein nahi mila: {job['source_path']}")

    touch(job, "Video copy ho raha hai")
    src = work / ("src" + src_drive.suffix.lower())
    if not src.exists() or src.stat().st_size != src_drive.stat().st_size:
        shutil.copyfile(src_drive, src)

    # 1) transcript (resumable)
    tpath = out_dir / "transcript.json"
    if tpath.exists():
        segments = json.loads(tpath.read_text("utf-8"))
    else:
        touch(job, "Audio nikal raha hoon")
        chunks = extract_audio_chunks(src, work)
        touch(job, f"Transcript ban raha hai (0/{len(chunks)})")
        segments = transcribe_chunks(chunks, job.get("language"),
                                     on_progress=lambda i, n: touch(job, f"Transcript {i}/{n}"))
        write_json(tpath, segments)
    if not segments:
        raise RuntimeError("Transcript khali hai (awaaz nahi mili?)")

    # 2) moments (resumable)
    ppath = out_dir / "picks.json"
    if ppath.exists():
        picks = json.loads(ppath.read_text("utf-8"))
    else:
        touch(job, "Best moments dhoondh raha hoon")
        cands = pick_candidates(segments, job["num_shorts"], job.get("brand_rules") or "",
                                on_progress=lambda i, n: touch(job, f"Moments {i}/{n}"))
        picks = select_top(cands, job["num_shorts"])
        write_json(ppath, picks)
    if not picks:
        raise RuntimeError("Koi achha moment nahi mila")

    # 3) har clip
    roman = job.get("caption_script") == "roman" and job.get("language") != "en"
    style = caption_style_for(job)
    fontsdir = stage_fonts(work)
    items = []
    for i, p in enumerate(picks, 1):
        name = f"short_{i:02d}"
        mp4_final, meta_path = out_dir / f"{name}.mp4", out_dir / f"{name}.json"
        if mp4_final.exists() and meta_path.exists():
            items.append(json.loads(meta_path.read_text("utf-8")))
            continue
        touch(job, f"Clip {i}/{len(picks)} ban rahi hai")
        words = clip_words(segments, p["start"], p["end"])
        if roman:
            words = romanize_words(words)
        ass_name = f"{name}.ass"
        write_ass(work / ass_name, words, style)
        local = work / f"{name}.mp4"
        render_clip(src, p["start"], p["end"], ass_name, local, job.get("layout") or "blurfit", work, fontsdir)
        clip_text = " ".join(s["text"] for s in segments if s["end"] > p["start"] and s["start"] < p["end"])
        touch(job, f"Clip {i}/{len(picks)}: title/description")
        meta = make_metadata(clip_text, job, p.get("hook", ""))
        part = out_dir / f"{name}.mp4.part"
        shutil.copyfile(local, part)
        os.replace(part, mp4_final)
        item = {"index": i, "clip_name": name, "file": f"{job['project']}/{jid}/{name}.mp4",
                "start": round(p["start"], 2), "end": round(p["end"], 2),
                "duration": round(p["end"] - p["start"], 2), "hook": p.get("hook", ""),
                # Portal ka "Full SEO" isi se lamba description banata hai (clip mein jo bola gaya)
                "transcript": clip_text.strip()[:3000], **meta}
        write_json(meta_path, item)
        items.append(item)

    write_json(out_dir / "shorts.json", items)
    with open(out_dir / "shorts.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["index", "clip_name", "file", "start", "end", "duration", "hook", "title", "description",
                    "hashtags", "tags"])
        for it in items:
            w.writerow([it["index"], it["clip_name"], it["file"], it["start"], it["end"], it["duration"], it["hook"],
                        it["title"], it["description"], " ".join(it["hashtags"]), ", ".join(it["tags"])])
    shutil.rmtree(work, ignore_errors=True)
    return {"folder": f"{job['project']}/{jid}", "shorts": items}


# %% [markdown]
# ## 8. Worker loop (queue se job uthana)

# %%
def ensure_fonts():
    if IN_COLAB:
        subprocess.run("apt-get -qq install -y fonts-dejavu-core fonts-lohit-deva >/dev/null 2>&1 || true", shell=True)


def ensure_ready():
    install_embedded_fonts()
    missing = [n for n, v in (("SUPABASE_URL", SUPABASE_URL), ("SUPABASE_SERVICE_KEY", SUPABASE_KEY),
                              ("GROQ_API_KEY", GROQ_API_KEY)) if not v]
    if missing:
        raise RuntimeError(f"Colab Secrets mein ye add karo (aur 'Notebook access' on karo): {missing}")
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg nahi mila")
    if IN_COLAB:
        colab_drive.mount("/content/drive")
        ensure_fonts()
    if not Path(DRIVE_ROOT).is_dir():
        raise RuntimeError(f"Drive folder nahi mila: {DRIVE_ROOT}")
    check_models()
    Path(WORK_ROOT).mkdir(parents=True, exist_ok=True)


def _job_patch(job, data, status="processing"):
    sb_patch("clip_jobs", {"id": job["id"], "worker_id": WORKER_ID, "status": status},
             {**data, "updated_at": now_iso()})


def handle_failure(job, exc):
    msg = f"{type(exc).__name__}: {exc}"[:1000]
    print(f"[{job['id'][:8]}] FAIL: {msg}")
    traceback.print_exc()
    final = job.get("attempts", 1) >= MAX_ATTEMPTS
    _job_patch(job, {"status": "failed" if final else "queued", "error": msg,
                     "progress": "Fail ho gaya" if final else "Dobara try hoga", "worker_id": None})


def worker_loop(exit_when_idle=False, preflight=True):
    if preflight:
        ensure_ready()
    print(f"Worker {WORKER_ID} chalu. Tab khula rakhein. Stop: Runtime > Interrupt.")
    while True:
        try:
            idle_heartbeat()
            rows = sb_rpc("claim_next_job", {"p_worker": WORKER_ID, "p_stale_minutes": STALE_MINUTES,
                                             "p_max_attempts": MAX_ATTEMPTS})
        except KeyboardInterrupt:
            raise
        except Exception as e:
            print("queue error:", e)
            time.sleep(POLL_SECONDS)
            continue
        if not rows:
            if exit_when_idle:
                return
            time.sleep(POLL_SECONDS)
            continue
        job = rows[0]
        print(f"Job mili: {job['id']} brand={job['brand']!r} num_shorts={job['num_shorts']} attempt {job['attempts']}")
        try:
            output = process_job(job)
            _job_patch(job, {"status": "done", "progress": f"{len(output['shorts'])} Shorts ready",
                             "output": output, "error": None})
            print(f"[{job['id'][:8]}] done")
        except LeaseLost as e:
            print("Lease gaya, kaam chhod diya:", e)
        except KeyboardInterrupt:
            try:  # attempt waste na ho
                _job_patch(job, {"status": "queued", "worker_id": None, "attempts": max(0, job["attempts"] - 1),
                                 "progress": "Worker band hua, dobara uthayi jayegi"})
            except Exception as e2:
                print("requeue fail:", e2)
            raise
        except Exception as e:
            try:
                handle_failure(job, e)
            except Exception as e2:
                print("failure status likhne mein bhi error:", e2)


# %% [markdown]
# ## 9. Chalao

# %%
if __name__ == "__main__":
    worker_loop()
