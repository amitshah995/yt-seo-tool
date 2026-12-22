# Shorts pipeline: setup guide (Hinglish)

Is guide ke saath poora flow ye hai: **portal.html** se job banao -> **Colab worker** clips banata hai -> clips **Drive** mein aati hain -> portal se **YouTube channels** par post/schedule.

> Jo cheez maine khud chala kar dekhi hai wo "Tested" likhi hai. Jo sirf docs/yaadasht par based hai wo **[UNVERIFIED]** hai: pehli baar karte waqt khud confirm karna.

## 0. Pehle ye samjho
- Sab kuch aapke **apne channels** ke liye hai. Aap hi OAuth consent doge.
- Colab notebook ko **tab khula rakhna** padega, aur wo apne aap dobara start nahi hoti.
- Pehle hafte sab **private** upload rakho, public baad mein.

## 1. Supabase
1. Supabase project kholo -> **SQL Editor**.
2. `supabase/001_clip_jobs.sql` ka poora text paste karke Run.
3. Phir `supabase/002_brands_channels_posts.sql` Run, phir `supabase/003_caption_style.sql` Run (caption style ke liye). (Teeno safe hain: dobara run karne par kuch nahi bigadta.)
4. **Settings -> API** se `Project URL` (= `SUPABASE_URL`) aur `service_role` key (= `SUPABASE_SERVICE_KEY`) copy karo. Service key kisi ko mat do, sirf Vercel aur Colab Secrets mein rakho.

Tested: dono SQL files local Postgres 16 par chalayi gayi (do baar), queue functions (claim, lease, stale requeue, max attempts) ka test hua. Supabase ke REST layer par nahi chalayi gayi.

## 2. Vercel env vars
Vercel project -> Settings -> Environment Variables:

| Naam | Kya daalna hai |
|---|---|
| `SUPABASE_URL` | Supabase Project URL |
| `SUPABASE_SERVICE_KEY` | Supabase service_role key |
| `APP_PASSWORD` | Portal ka password (lamba rakho) |
| `ANTHROPIC_API_KEY` | Claude API key (Shorts SEO ke liye) |
| `MODEL` | Optional. Khali chhodo to `claude-sonnet-5-5` |
| `GOOGLE_CLIENT_ID` | Google Cloud OAuth client ID (step 3) |
| `GOOGLE_CLIENT_SECRET` | Google Cloud OAuth client secret |
| `OAUTH_REDIRECT_URI` | `https://<aapka-vercel-domain>/api/oauth-callback` |
| `TOKEN_ENC_KEY` | 32 random bytes, base64. Banane ke liye: `openssl rand -base64 32` |

`TOKEN_ENC_KEY` kho diya to saare channels dobara connect karne padenge. Isko kahin safe jagah (password manager) mein bhi rakho.
Env vars badalne ke baad Vercel par **Redeploy** karo.

## 3. Google Cloud (YouTube + Drive)
1. https://console.cloud.google.com -> naya project banao.
2. **APIs & Services -> Library**: **YouTube Data API v3** aur **Google Drive API** dono Enable karo.
3. **OAuth consent screen**: User type *External*. App name, support email bharo. **Test users** mein wo saare Google accounts jodo jinke YouTube channels aur Drive aap connect karoge.
4. **Scopes**: wahi add karo jo `api/oauth-start.js` maangta hai (aam taur par YouTube upload aur Drive read-only; pakka karne ke liye us file mein `scope` dekho).
5. **Credentials -> Create credentials -> OAuth client ID -> Web application**.
   - Authorized redirect URI: bilkul wahi jo `OAUTH_REDIRECT_URI` mein hai (https, exact match).
6. Client ID aur Secret ko Vercel env vars mein daalo.

**Dhyan rakho [UNVERIFIED, Google ke current rules check karo]:**
- *Testing* mode mein external app ke refresh tokens kuch din (mere jaankari mein 7 din) mein expire ho jaate hain. Tab channel "Dobara connect karo" dikhayega. App ko *In production* karne par ye rukta hai, par verify na hone par consent screen par "unverified app" warning aati hai.
- Jo YouTube API projects verify/audit nahi hue, unke **API se upload kiye video private lock ho sakte hain**. Is par audit form bharna pad sakta hai. Isliye shuru mein jo bhi upload ho wo private rahega, aur aapko YouTube Studio mein public/schedule karna pad sakta hai.
- Roz ki **quota** seemit hai. Google Cloud console -> APIs & Services -> YouTube Data API v3 -> **Quotas** page par asli number dekho. Ek upload kaafi quota khata hai. Quota badhane ke liye alag-alag projects mat banao, ye Google ke rules ke khilaaf hai.

## 4. Groq key (worker ke liye)
https://console.groq.com se API key banao. Free tier ki limits hain (requests/minute aur audio seconds/din), bade orders ke liye worker ruk kar dobara koshish karta hai.
Gemini/Groq free tier mein client ke private video mat daalo jab tak unki data policy na padh lo.

## 5. Colab worker
1. Drive mein `ShortsTool/inbox` folder banao. Videos yahin rakho.
2. `worker/shorts_worker.ipynb` ko Colab mein kholo (Drive mein upload karke ya GitHub se).
3. Colab ke left side **Secrets (chabi ka icon)** mein 3 secrets banao, "Notebook access" ON karke:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_KEY`
   - `GROQ_API_KEY`
4. **Runtime -> Run all**. Drive permission maangega: Allow karo. Notebook ab har ~30 second mein queue dekhegi.
5. Is tab ko **khula rakho**, laptop sleep mein na jaye. Disconnect hui to atki job 20 minute baad wapas queue mein aa jaati hai, aur notebook dobara chalane par aage badhti hai.
6. Colab notebook ka link portal mein: header ka **"Colab link set karo"** button -> link paste karo. Phir "Notebook kholein" seedha wahan le jaayega.

Portal ke header mein **Worker Online** (hara) tab dikhega jab notebook chal rahi ho. **Offline** (laal) dikhe to notebook kholo.

## 6. Pehla test job
1. Portal kholo: `https://<aapka-domain>/portal.html`, password daalo.
2. **Brand** jodo ("Brand rules aur naya brand" kholo). Rules mein likho kya nahi kehna, jaise "Koi medical claim ya guarantee nahi".
3. Chhota video (5-10 min) `ShortsTool/inbox/test.mp4` mein rakho.
4. **Video ka Drive path** mein `ShortsTool/inbox/test.mp4`, Shorts = 3, **Process karo**.
5. Job "Queue mein" -> "Chal raha hai" -> "Ready". Clips Drive mein `ShortsTool/<job_id>/short_01.mp4` ... aati hain.
6. "Dekho aur post karo" se titles/descriptions dekho. Pehle clips Drive mein khud play karke check karo (captions, crop).

## 7. Channels jodna aur pehla post
1. Left side **Channels** -> brand chuno -> **+ YouTube channel jodo**. Google consent par sahi channel wala account chuno. (Brand account ho to usi channel ko select karo.)
2. **+ Drive jodo** (ek baar): wo Google account jiske Drive mein clips hain.
3. Job ke planner mein channels chuno -> **Auto-spread** -> har row dekho (title, channel, time, privacy) -> **Queue mein daalo**.
4. **Poster abhi chalao** dabao. Post ho jaye to queue mein "Upload ho gaya" aur "dekho" link aata hai.

## 8. Risks (seedhi baat)
- **Same clip kai channels par** = YouTube ise repeated/mass-produced content maan sakta hai, monetization/reach par asar. Portal ka default "har clip ek channel par" hai. Alag channels ke liye "AI title" se alag title banao.
- **Medical/legal brands** (jaise Dr Ashish Khare): brand rules mein saaf likho. AI galti kar sakta hai, publish se pehle titles padho.
- **API upload private lock / audit / quota**: upar step 3 dekho.
- **Refresh token expiry** (Testing mode): channel "Dobara connect karo" dikhaye to wapas jodo.
- **Colab**: tab khula rakhna padta hai, free runtime ki limits badalti rehti hain. Roz ka kaam pakka ho jaye to wahi worker code chhote VPS par daal do.
- **Password URL mein**: "Channel jodo" button `/api/oauth-start?...&p=<password>` kholta hai, to password browser history mein reh sakta hai. Sirf apne device par use karo.

## 9. Tests chalana (developers)
```bash
node --test tests/shorts-seo/seo.test.mjs tests/shorts-seo/portal.test.mjs   # unit tests (Node 22)
node tests/shorts-seo/mock-server.js 8787 &                                   # mock API + portal (password: test)
python3 tests/shorts-seo/browser_check.py                                      # real Chrome check (playwright + google-chrome)
```
Mock server ko har browser run se pehle restart karo (wo state memory mein rakhta hai).
