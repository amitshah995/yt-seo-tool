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
SUPABASE_KEY = secret("SUPABASE_SERVICE_KEY")
GROQ_API_KEY = secret("GROQ_API_KEY")

# Groq ke model ids (badal sakte ho; startup par check hota hai)
WHISPER_MODEL = "whisper-large-v3-turbo"
LLM_MODEL = "llama-3.3-70b-versatile"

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
    h = {"apikey": SUPABASE_KEY, "Authorization": f"Bearer {SUPABASE_KEY}", "Content-Type": "application/json"}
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
    res = groq_post("/chat/completions", json={
        "model": LLM_MODEL,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "temperature": temperature,
        "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
    })
    return parse_json(res["choices"][0]["message"]["content"])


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
    segs = []
    for n, (path, offset) in enumerate(chunks, 1):
        data = {"model": WHISPER_MODEL, "response_format": "verbose_json", "temperature": "0"}
        if language and language != "auto":
            data["language"] = language
        res = groq_post("/audio/transcriptions", files={"file": (Path(path).name, Path(path).read_bytes())}, data=data)
        for s in res.get("segments", []):
            text = (s.get("text") or "").strip()
            if not text or (s.get("no_speech_prob") or 0) > 0.9:
                continue
            segs.append({"start": round(float(s["start"]) + offset, 2), "end": round(float(s["end"]) + offset, 2),
                         "text": text})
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
# ## 5. Captions (ASS) aur clip render

# %%
def caption_chunks(segments, start, end, words_per=5):
    """Clip ke andar ke segments ko <=5 words ke tukdon mein todo. Time clip-relative (0 se)."""
    out = []
    for s in segments:
        dur = s["end"] - s["start"]
        overlap = min(s["end"], end) - max(s["start"], start)
        if dur <= 0 or overlap < 0.5 * dur:
            continue
        words = s["text"].split()
        if not words:
            continue
        t0, t1 = max(s["start"], start), min(s["end"], end)
        cur, total = t0, len(words)
        for i in range(0, total, words_per):
            g = words[i:i + words_per]
            d = (t1 - t0) * len(g) / total
            out.append([round(cur - start, 2), round(cur + d - start, 2), " ".join(g)])
            cur += d
    return out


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


def ass_time(t):
    t = max(0.0, t)
    h, m, s = int(t // 3600), int(t % 3600 // 60), t % 60
    return f"{h}:{m:02d}:{s:05.2f}"


def ass_escape(t):
    return t.replace("\\", "").replace("{", "(").replace("}", ")").replace("\r", " ").replace("\n", " ").strip()


def write_ass(path, chunks, w=1080, h=1920, font="DejaVu Sans", size=68, margin_v=520):
    head = (
        "[Script Info]\nScriptType: v4.00+\n"
        f"PlayResX: {w}\nPlayResY: {h}\nWrapStyle: 2\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, "
        "Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, "
        "MarginR, MarginV, Encoding\n"
        f"Style: Default,{font},{size},&H00FFFFFF,&H000000FF,&H00000000,&H64000000,1,0,0,0,100,100,0,0,1,5,1,2,60,60,"
        f"{margin_v},1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    lines = [f"Dialogue: 0,{ass_time(a)},{ass_time(max(b, a + 0.2))},Default,,0,0,0,,{ass_escape(t)}"
             for a, b, t in chunks if ass_escape(t)]
    Path(path).write_text(head + "\n".join(lines) + "\n", encoding="utf-8")


def render_clip(src, start, end, ass_name, out_path, layout, cwd):
    """9:16 (1080x1920) clip. ffmpeg cwd=work dir, taaki ass file ka naam bina escape ke chale."""
    dur = max(0.5, end - start)
    if layout == "crop":
        vf = ["-vf", f"scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,ass={ass_name}"]
    else:  # blurfit: chhota blur background + beech mein poora video
        fc = ("[0:v]split=2[bg][fg];"
              "[bg]scale=108:192:force_original_aspect_ratio=increase,crop=108:192,boxblur=3:2,"
              "scale=1080:1920,setsar=1[b];"
              "[fg]scale=1080:1920:force_original_aspect_ratio=decrease,setsar=1[f];"
              f"[b][f]overlay=(W-w)/2:(H-h)/2,ass={ass_name}[v]")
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
    items = []
    for i, p in enumerate(picks, 1):
        name = f"short_{i:02d}"
        mp4_final, meta_path = out_dir / f"{name}.mp4", out_dir / f"{name}.json"
        if mp4_final.exists() and meta_path.exists():
            items.append(json.loads(meta_path.read_text("utf-8")))
            continue
        touch(job, f"Clip {i}/{len(picks)} ban rahi hai")
        chunks = caption_chunks(segments, p["start"], p["end"])
        lines = to_roman([c[2] for c in chunks]) if roman else [c[2] for c in chunks]
        chunks = [[c[0], c[1], t] for c, t in zip(chunks, lines)]
        ass_name = f"{name}.ass"
        write_ass(work / ass_name, chunks)
        local = work / f"{name}.mp4"
        render_clip(src, p["start"], p["end"], ass_name, local, job.get("layout") or "blurfit", work)
        clip_text = " ".join(s["text"] for s in segments if s["end"] > p["start"] and s["start"] < p["end"])
        touch(job, f"Clip {i}/{len(picks)}: title/description")
        meta = make_metadata(clip_text, job, p.get("hook", ""))
        part = out_dir / f"{name}.mp4.part"
        shutil.copyfile(local, part)
        os.replace(part, mp4_final)
        item = {"index": i, "clip_name": name, "file": f"{job['project']}/{jid}/{name}.mp4",
                "start": round(p["start"], 2), "end": round(p["end"], 2),
                "duration": round(p["end"] - p["start"], 2), "hook": p.get("hook", ""), **meta}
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
