"""worker.py ko `# %%` markers par todkar shorts_worker.ipynb banata hai.
Chalao:  python3 worker/build_notebook.py
"""
import base64
import io
import re
import sys
import zipfile
from pathlib import Path

import nbformat

HERE = Path(__file__).parent

INTRO = """# Shorts Worker (Colab)

Ye notebook queue (Supabase) se kaam uthati hai: **video -> transcript (Groq) -> best moments -> 9:16 Shorts with captions -> title/description/hashtags**. Clips Google Drive mein jaati hain.

## Pehli baar setup
1. **Colab Secrets** (left sidebar mein chabi wala icon) mein ye 3 add karo aur har ek par *Notebook access* ON karo:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_KEY`
   - `GROQ_API_KEY`
2. Supabase SQL Editor mein `supabase/001_clip_jobs.sql`, `002_brands_channels_posts.sql` aur `003_caption_style.sql` run karo (ek baar).
3. Google Drive (My Drive) mein folder banao: `ShortsTool/inbox/` aur apna video wahan daalo, jaise `ShortsTool/inbox/episode1.mp4`.

## Job kaise daalein
Portal se, ya Supabase SQL Editor mein:
```sql
insert into clip_jobs (brand, project, source_path, num_shorts, language, brand_rules)
values ('Test', 'ShortsTool', 'ShortsTool/inbox/episode1.mp4', 3, 'hi', 'Koi guarantee ya medical claim nahi.');
```
Output Drive mein `ShortsTool/<job_id>/` folder mein aayega (`short_01.mp4`, `shorts.csv`, ...).

## Chalane ka tarika
- Menu: **Runtime > Run all**. Drive ki permission maangega: Allow karo.
- **Ye tab khula rakho** aur laptop sleep mein na jaye. Colab idle/limit par disconnect ho sakta hai: adhoori job apne aap queue mein wapas aa jayegi, bas notebook dobara Run all karo.
- Rokne ke liye: **Runtime > Interrupt execution**. Chal rahi job queue mein wapas chali jati hai.
- Portal par "Worker online" tabhi dikhega jab ye notebook chal rahi ho.
"""


def fonts_b64():
    """worker/fonts/*.ttf ko zip + base64 karke notebook mein embed karte hain (notebook akeli chal sake)."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted((HERE / "fonts").glob("*.ttf")):
            z.write(f, f.name)
    return base64.b64encode(buf.getvalue()).decode()


def build():
    src = (HERE / "worker.py").read_text(encoding="utf-8")
    parts = re.split(r"^# %%(.*)$", src, flags=re.M)
    # parts: [prefix, header1, body1, header2, body2, ...]
    cells = [nbformat.v4.new_markdown_cell(INTRO),
             nbformat.v4.new_markdown_cell("Caption fonts (Montserrat ExtraBold, Archivo Black; SIL OFL) is cell mein embedded hain. "
                                           "License: `worker/THIRD_PARTY_NOTICES.md`. Isko mat chhedo."),
             nbformat.v4.new_code_cell("# Embedded caption fonts (zip, base64)\nEMBEDDED_FONTS_B64 = \"" + fonts_b64() + "\"")]
    for header, body in zip(parts[1::2], parts[2::2]):
        body = body.strip("\n")
        if not body.strip():
            continue
        if "[markdown]" in header:
            md = "\n".join(re.sub(r"^# ?", "", ln) for ln in body.splitlines())
            cells.append(nbformat.v4.new_markdown_cell(md))
        else:
            cells.append(nbformat.v4.new_code_cell(body))
    nb = nbformat.v4.new_notebook(cells=cells)
    nb.metadata["kernelspec"] = {"name": "python3", "display_name": "Python 3", "language": "python"}
    nb.metadata["colab"] = {"name": "shorts_worker.ipynb", "provenance": []}
    nbformat.validate(nb)
    out = HERE / "shorts_worker.ipynb"
    nbformat.write(nb, out)
    return out


if __name__ == "__main__":
    print("wrote", build())
