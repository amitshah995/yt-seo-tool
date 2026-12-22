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
