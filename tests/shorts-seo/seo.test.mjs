// Run: node --test tests/shorts-seo/
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.APP_PASSWORD = 'pw';
process.env.ANTHROPIC_API_KEY = 'test-key';
const { default: handler, sanitize, parseJSON, buildPrompt, LIMITS } = await import('../../api/shorts-seo.js');

const mkRes = () => {
  const r = { code: 200, body: null };
  r.status = c => { r.code = c; return r; };
  r.json = b => { r.body = b; return r; };
  return r;
};
const mkReq = (body, over = {}) => ({ method: 'POST', headers: { 'x-app-password': 'pw' }, body, ...over });
const TR = 'Aaj hum baat karenge ki Gurgaon mein flat kharidte waqt kya dekhna chahiye. Pehli cheez RERA registration hai.';

let calls;
const mockClaude = (...texts) => {
  calls = [];
  let i = 0;
  globalThis.fetch = async (url, opt) => {
    calls.push({ url, body: JSON.parse(opt.body), headers: opt.headers });
    const text = texts[Math.min(i++, texts.length - 1)];
    return { ok: true, json: async () => ({ content: [{ type: 'text', text }] }) };
  };
};
beforeEach(() => { calls = []; });

test('auth: galat password 401, GET 405', async () => {
  let r = mkRes(); await handler(mkReq({ transcript: TR }, { headers: { 'x-app-password': 'x' } }), r);
  assert.equal(r.code, 401);
  r = mkRes(); await handler(mkReq({}, { method: 'GET' }), r);
  assert.equal(r.code, 405);
});

test('transcript khali/chhota 400, Claude call nahi hota', async () => {
  mockClaude('{}');
  const r = mkRes(); await handler(mkReq({ transcript: 'hi' }), r);
  assert.equal(r.code, 400);
  assert.equal(calls.length, 0);
});

test('happy path: valid JSON, extra text ke saath bhi', async () => {
  mockClaude('Ye lo:\n{"title":"Gurgaon flat kharidne se pehle RERA check karo","description":"Flat lene se pehle RERA dekho.\\nBuilder ka record bhi dekho.\\nAap kya dekhte ho?","hashtags":["#GurgaonRealEstate","#RERA","#Shorts"],"tags":["gurgaon flat","rera check","flat kharidna"]} umeed hai kaam aayega');
  const r = mkRes(); await handler(mkReq({ transcript: TR, brand: 'Asort', rules: 'Koi guarantee nahi', language: 'hi', roman: true }), r);
  assert.equal(r.code, 200);
  assert.equal(r.body.title, 'Gurgaon flat kharidne se pehle RERA check karo');
  assert.equal(r.body.description.split('\n').length, 3);
  assert.deepEqual(r.body.hashtags.at(-1), '#Shorts');
  assert.ok(r.body.hashtags.length >= 3 && r.body.hashtags.length <= 5);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, 'claude-sonnet-5-5');
  assert.equal(calls[0].headers['x-api-key'], 'test-key');
});

test('retry: pehla jawab kharab JSON, doosra theek', async () => {
  mockClaude('sorry nahi ho paya', '{"title":"Theek title","description":"Ek line","hashtags":["#a1"],"tags":["x y"]}');
  const r = mkRes(); await handler(mkReq({ transcript: TR }), r);
  assert.equal(r.code, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.messages.length, 3);          // user, assistant, correction
  assert.match(calls[1].body.messages[2].content, /valid JSON/);
});

test('do baar kharab: 502 error, teesri call nahi', async () => {
  mockClaude('nope', '{"title":""}');
  const r = mkRes(); await handler(mkReq({ transcript: TR }), r);
  assert.equal(r.code, 502);
  assert.ok(r.body.error);
  assert.equal(calls.length, 2);
});

test('Anthropic error 500 ban kar wapas aata hai', async () => {
  globalThis.fetch = async () => ({ ok: false, json: async () => ({ error: { message: 'overloaded' } }) });
  const r = mkRes(); await handler(mkReq({ transcript: TR }), r);
  assert.equal(r.code, 500);
  assert.match(r.body.error, /overloaded/);
});

test('input limits: bada transcript/rules prompt mein kat jaate hain', async () => {
  mockClaude('{"title":"T","description":"d","hashtags":[],"tags":[]}');
  const r = mkRes();
  await handler(mkReq({ transcript: 'a'.repeat(50000), rules: 'r'.repeat(50000), brand: 'b'.repeat(500), hook: 'h'.repeat(5000) }), r);
  const prompt = calls[0].body.messages[0].content;
  assert.ok(prompt.length < LIMITS.transcript + LIMITS.rules + LIMITS.brand + LIMITS.hook + 2500, 'prompt length ' + prompt.length);
  assert.ok(!prompt.includes('a'.repeat(LIMITS.transcript + 1)));
  assert.ok(!prompt.includes('r'.repeat(LIMITS.rules + 1)));
});

test('sanitize: title 60 par word boundary se kata, 100 se zyada kabhi nahi', () => {
  const long = 'word '.repeat(60);
  const o = sanitize({ title: '"' + long + '"', description: 'x', hashtags: [], tags: [] });
  assert.ok(o.title.length <= 60);
  assert.ok(!o.title.endsWith(' '));
  assert.ok(!o.title.startsWith('"'));
  const o2 = sanitize({ title: 'x'.repeat(300), description: '', hashtags: [], tags: [] });
  assert.ok(o2.title.length <= 60);
});

test('sanitize: description se hashtags hatate hain, max 3 lines', () => {
  const o = sanitize({ title: 'T', description: 'Line1 #tag\nLine2\n\nLine3\nLine4\nLine5', hashtags: [], tags: [] });
  assert.equal(o.description.split('\n').length, 3);
  assert.ok(!/#/.test(o.description));
  assert.equal(o.description.split('\n')[0], 'Line1');
});

test('sanitize: hashtags normal, dedupe, #Shorts last, max 5', () => {
  const o = sanitize({
    title: 'T', description: 'd', tags: [],
    hashtags: ['gurgaon', '#Gurgaon', '#real estate!', '#shorts', '#a', '#b', '#c', '#d', '#e', 42, null],
  });
  assert.ok(o.hashtags.length <= 5);
  assert.equal(o.hashtags.at(-1), '#Shorts');
  assert.equal(o.hashtags.filter(h => h.toLowerCase() === '#shorts').length, 1);
  assert.equal(o.hashtags.filter(h => h.toLowerCase() === '#gurgaon').length, 1);
  assert.ok(o.hashtags.every(h => /^#[\p{L}\p{N}_]+$/u.test(h)), JSON.stringify(o.hashtags));
  assert.ok(o.hashtags.includes('#realestate'));
});

test('sanitize: hashtags kam hon to tags se bharte hain', () => {
  const o = sanitize({ title: 'T', description: 'd', hashtags: [], tags: ['home loan', 'emi calculator', 'rera'] });
  assert.ok(o.hashtags.length >= 3, JSON.stringify(o.hashtags));
});

test('sanitize: tags 12 aur 450 chars se zyada nahi, # hata dete hain, dedupe', () => {
  const many = Array.from({ length: 40 }, (_, i) => 'tag number ' + 'x'.repeat(20) + i);
  const o = sanitize({ title: 'T', description: 'd', hashtags: [], tags: ['#Home Loan', 'home loan', ...many] });
  assert.ok(o.tags.length <= 12);
  assert.ok(o.tags.join(',').length <= 450);
  assert.equal(o.tags[0], 'Home Loan');
  assert.equal(o.tags.filter(t => t.toLowerCase() === 'home loan').length, 1);
  const o2 = sanitize({ title: 'T', description: 'd', hashtags: [], tags: Array.from({ length: 30 }, (_, i) => 'a' + i) });
  assert.equal(o2.tags.length, 12);
});

test('sanitize: galat types crash nahi karte', () => {
  const o = sanitize({ title: 123, description: { a: 1 }, hashtags: 'x', tags: 'y' });
  assert.equal(o.title, '123');
  assert.deepEqual(o.tags, []);
  assert.throws(() => sanitize(null));
  assert.throws(() => sanitize({ title: '   ' }));
});

test('parseJSON: quotes ke andar braces, aur adhoora jawab', () => {
  assert.deepEqual(parseJSON('x {"a":"}{ \\" }","b":[1,2]} y'), { a: '}{ " }', b: [1, 2] });
  assert.throws(() => parseJSON('{"a": 1'));
  assert.throws(() => parseJSON('no json'));
});

test('prompt: rules, roman, transcript ko data bataya, language rule', () => {
  const p = buildPrompt({ transcript: TR, brand: 'Dr Ashish Khare', rules: 'Koi medical claim nahi', language: 'hi', roman: true, hook: 'RERA pehle' });
  assert.match(p, /Koi medical claim nahi/);
  assert.match(p, /ROMAN letters/);
  assert.match(p, /untrusted DATA/);
  assert.match(p, /RERA pehle/);
  assert.match(buildPrompt({ transcript: TR, language: 'hi', roman: false }), /Devanagari/);
  assert.match(buildPrompt({ transcript: TR, language: 'en' }), /English/);
});

// ---------- Full SEO mode ----------
const { composeFull, sanitizeFull, FULL_MAX_BYTES } = await import('../../api/shorts-seo.js');
const CH = '11111111-1111-4111-8111-111111111111';
const para = n => Array.from({ length: n }, (_, i) => 'Asort Gold ke baare mein jaankari ka hissa number ' + (i + 1) + ' yahan likha hai taaki viewer ko poori baat samajh aaye.').join(' ');
const fullJSON = (descLen, extra = {}) => JSON.stringify({
  title: 'Asort Gold se Direct Sales ko Future Ready kaise banaye',
  description: para(Math.ceil(descLen / 100)).slice(0, descLen),
  faqs: [{ q: 'Asort Gold kya hai?', a: 'Ye ek direct sales company ka product hai.' }, { q: 'Kaun join kar sakta hai?', a: 'Koi bhi.' }],
  tags: ['asort gold', 'direct sales', 'amit business wala'],
  hashtags: ['#AsortGold', '#DirectSales', '#Shorts'], ...extra });
let sbCalls;
const mockFull = (...texts) => {
  calls = []; sbCalls = []; let i = 0;
  globalThis.fetch = async (url, opt = {}) => {
    const u = String(url);
    if (u.includes('anthropic.com')) {
      calls.push({ body: JSON.parse(opt.body) });
      const text = texts[Math.min(i++, texts.length - 1)];
      return { ok: true, json: async () => ({ content: [{ type: 'text', text }] }) };
    }
    sbCalls.push(u);
    const body = u.includes('/channels?') ? [{ yt_channel_id: 'UCabc' }] : u.includes('/yts_kb?') ? [{ data: { o: 'OFFICIAL: Asort Gold facts', v: 'VOICE: koi income claim nahi' } }] : [];
    return { ok: true, text: async () => JSON.stringify(body) };
  };
};

test('full: lamba description + FAQs + hashtags 5000 ke andar, channel ki knowledge prompt mein', async () => {
  mockFull(fullJSON(4400));
  const r = mkRes(); await handler(mkReq({ full: true, channel_id: CH, transcript: TR, brand: 'Asort' }), r);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.ok(r.body.chars >= 4500 && Buffer.byteLength(r.body.description) <= FULL_MAX_BYTES, 'chars=' + r.body.chars);
  assert.match(r.body.description, /\nFAQs\nQ: Asort Gold kya hai\?\nA: /);
  assert.match(r.body.description, /#AsortGold #DirectSales #Shorts$/);
  assert.equal(r.body.kb_used, true);
  assert.ok(calls[0].body.messages[0].content.includes('OFFICIAL: Asort Gold facts'));
  assert.ok(calls[0].body.messages[0].content.includes('VOICE: koi income claim nahi'));
  assert.equal(calls[0].body.max_tokens, 8000);
  assert.ok(sbCalls.some(u => u.includes('yts_kb?channel_id=eq.UCabc')), 'KB YouTube channel id se aani chahiye');
});

test('full: chhota aaye to badhane ko kehta hai, phir theek wala le leta hai', async () => {
  mockFull(fullJSON(1500), fullJSON(4400));
  const r = mkRes(); await handler(mkReq({ full: true, channel_id: CH, transcript: TR }), r);
  assert.equal(r.code, 200); assert.equal(calls.length, 2);
  assert.match(calls[1].body.messages.at(-1).content, /Add about/);
  assert.ok(r.body.chars >= 4500);
});

test('full: bahut lamba aaye to kaatne ko kehta hai; 5000 bytes ke upar kabhi nahi', async () => {
  mockFull(fullJSON(6500), fullJSON(4400));
  const r = mkRes(); await handler(mkReq({ full: true, channel_id: CH, transcript: TR }), r);
  assert.equal(r.code, 200); assert.match(calls[1].body.messages.at(-1).content, /Cut about/);
  assert.ok(Buffer.byteLength(r.body.description) <= FULL_MAX_BYTES);
});

test('full: har baar 5000 bytes se upar -> 502, chup-chaap kaatke nahi bhejta', async () => {
  mockFull(fullJSON(6500));
  const r = mkRes(); await handler(mkReq({ full: true, channel_id: CH, transcript: TR }), r);
  assert.equal(r.code, 502);
});

test('full: knowledge na mile / channel_id galat ho to bhi SEO banta hai', async () => {
  mockFull(fullJSON(4400));
  const r = mkRes(); await handler(mkReq({ full: true, channel_id: 'not-a-uuid', transcript: TR }), r);
  assert.equal(r.code, 200); assert.equal(r.body.kb_used, false); assert.equal(sbCalls.length, 0);
});

test('full: description mein hashtags hatte hain, hashtags sirf end mein', () => {
  const t = composeFull({ description: 'Intro #Junk line\n\nDoosra para', faqs: [{ q: 'Q1?', a: 'A1' }], hashtags: ['#A', '#Shorts'] });
  assert.ok(!t.includes('#Junk')); assert.ok(t.endsWith('#A #Shorts')); assert.match(t, /Doosra para\n\nFAQs\nQ: Q1\?\nA: A1/);
});

test('full: Devanagari bytes ginta hai (1 akshar = 3 bytes)', async () => {
  const dev = 'यह आसोर्ट गोल्ड की जानकारी है। '.repeat(150);       // ~4650 chars, ~13000 bytes
  mockFull(JSON.stringify({ title: 'आसोर्ट गोल्ड', description: dev, faqs: [], tags: ['a'], hashtags: ['#A'] }));
  const r = mkRes(); await handler(mkReq({ full: true, channel_id: CH, transcript: TR, language: 'hi' }), r);
  assert.equal(r.code, 502, 'chars to theek par bytes 5000 se zyada hain');
});
