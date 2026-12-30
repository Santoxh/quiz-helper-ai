const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const rag = require('../rag.js');

const root = path.join(__dirname, '..');
const NOTES = `Q: What is the powerhouse of the cell? A: Mitochondria
Osmosis = movement of water across a semipermeable membrane

PHOTOSYNTHESIS
Chlorophyll absorbs light in the thylakoid membranes of chloroplasts.

The Treaty of Westphalia ended the Thirty Years War in 1648.`;

test('parses Q&A pairs, including non-Latin questions', () => {
  const pairs = rag.parseNotesToQA('Q: भारत की राजधानी क्या है? A: नई दिल्ली\nQ: सबसे बड़ा ग्रह? A: बृहस्पति');
  assert.equal(pairs.length, 2);
});

test('chunking covers every word of a long block', () => {
  const words = Array.from({ length: 1000 }, (_, i) => `word${i}`);
  const seen = new Set(rag.chunkPlainText(words.join(' '), 900).join(' ').split(' '));
  assert.ok(words.every(w => seen.has(w)));
});

test('BM25 ranks the relevant note first and ignores unrelated questions', () => {
  const chunks = rag.buildStudyChunks(NOTES, '', rag.parseNotesToQA(NOTES));
  const hits = rag.bm25Search(chunks, 'Which year did the Thirty Years War end?');
  assert.match(hits[0].text, /Westphalia/);
  assert.equal(rag.fuseHits([], rag.bm25Search(chunks, 'Who won the 2010 football world cup?')).strong.length, 0);
});

test('fusion prefers a chunk found by both retrievers', () => {
  const a = { id: 'a', text: 'a' }, b = { id: 'b', text: 'b' };
  const { strong } = rag.fuseHits([{ ...b, score: 0.9 }, { ...a, score: 0.8 }], [{ ...a, coverage: 0.9 }]);
  assert.deepEqual(strong.map(h => h.id), ['a', 'b']);
});

// Runs the real background.js with Chrome, IndexedDB and the network mocked.
function loadBackground({ storage, records = [], hf }) {
  const prompts = [];
  let listener;
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval: () => 0, AbortController, URL,
    importScripts: f => vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx),
    chrome: {
      debugger: { onDetach: { addListener() {} } },
      runtime: { onMessage: { addListener: fn => { listener = fn; } } },
      storage: { local: { get: (_k, cb) => cb({ ...storage }) } }
    },
    fetch: async (url, opts) => {
      if (url.includes('huggingface')) return hf();
      const body = JSON.parse(opts.body);
      prompts.push(body.messages[0].content);
      const content = '{"thought":"x","index":1,"answer":"Mitochondria","confidence":0.8}';
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    }
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), ctx);
  ctx.readStudyChunks = async () => records;
  return { prompts, ask: msg => new Promise(res => listener({ type: 'ASK_AI', openRouterKey: 'test', kb: 'RAW-NOTES', ...msg }, {}, res)) };
}

const QUESTION = { question: 'What is the powerhouse of the cell?', questionType: 'quiz', choices: ['Nucleus', 'Mitochondria'] };
const storage = { notes: NOTES, qaData: rag.parseNotesToQA(NOTES) };
const vec = i => Array.from({ length: 32 }, (_, k) => (k === i ? 1 : 0));

test('answers from notes with no HuggingFace token', async () => {
  const bg = loadBackground({ storage });
  const { ok, result } = await bg.ask(QUESTION);
  assert.ok(ok);
  assert.equal(result.rag.evidence[0].answer, 'Mitochondria');
  assert.match(bg.prompts[0], /STUDY EVIDENCE[\s\S]*Mitochondria/);
});

test('uses embeddings when the wording does not overlap', async () => {
  const records = rag.buildStudyChunks(NOTES, '', storage.qaData)
    .map(c => ({ ...c, model: 'm', embedding: vec(c.answer === 'Mitochondria' ? 0 : 1) }));
  const bg = loadBackground({ storage, records, hf: async () => ({ ok: true, text: async () => JSON.stringify(vec(0)) }) });
  const { result } = await bg.ask({ ...QUESTION, question: 'Organelle producing ATP?', hfToken: 't', hfModel: 'm' });
  assert.equal(result.rag.semantic, true);
  assert.equal(result.rag.evidence[0].answer, 'Mitochondria');
});

test('falls back to keyword search when HuggingFace fails', async () => {
  const records = rag.buildStudyChunks(NOTES, '', storage.qaData).map(c => ({ ...c, model: 'm', embedding: vec(0) }));
  const bg = loadBackground({ storage, records, hf: async () => ({ ok: false, status: 503, text: async () => 'down' }) });
  const { result } = await bg.ask({ ...QUESTION, hfToken: 't', hfModel: 'm' });
  assert.match(result.rag.warning, /keyword search only/);
  assert.equal(result.rag.evidence[0].answer, 'Mitochondria');
});

test('sends the raw notes when keyword search finds nothing', async () => {
  const bg = loadBackground({ storage });
  await bg.ask({ ...QUESTION, question: 'Organelle producing ATP?' });
  assert.match(bg.prompts[0], /RAW-NOTES/);
});

test('works with no notes at all', async () => {
  const { ok, result } = await loadBackground({ storage: {} }).ask({ ...QUESTION, kb: '' });
  assert.ok(ok);
  assert.equal(result.rag, undefined);
});
