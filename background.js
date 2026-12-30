// background.js v12.0 — MERGED BEST OF BOTH VERSIONS
// Old v9: OpenRouter+Groq racing, notes-augmented context, negation detection, learning loop
// New v11: Smart model selection, chain-of-thought "thought" field, answer cache, fast CDP
// Slider: step-snapping, range clamping, unit-aware prompts

importScripts('rag.js');

const _alive = setInterval(() => {}, 25000);
let _quizModel = null;
let _fastModel = null;

const HF_EMBED_MODEL_DEFAULT = 'BAAI/bge-small-en-v1.5';
const HF_ROUTER_ENDPOINT = 'https://router.huggingface.co/hf-inference/models/';
const HF_LEGACY_ENDPOINT = 'https://api-inference.huggingface.co/models/';
const STUDY_DB_NAME = 'kai-study-rag';
const STUDY_DB_VERSION = 1;
const STUDY_STORE = 'chunks';
const RAG_TOP_K = 5;
const RAG_MIN_SIMILARITY = 0.50;
const RAG_MIN_COVERAGE = 0.50;
const RAG_EMBED_TIMEOUT_MS = 6000;
const OPENROUTER_MODEL_DEFAULT = 'google/gemma-4-31b-it:free';

// ── CDP State ────────────────────────────────────────────────────────────────
const _attached = new Set();

async function ensureAttached(tabId) {
  if (_attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    _attached.add(tabId);
  } catch(e) {
    if (e.message?.includes('already attached')) _attached.add(tabId);
    else throw e;
  }
}

async function safeDetach(tabId) {
  if (!_attached.has(tabId)) return;
  try { await chrome.debugger.detach({ tabId }); } catch {}
  _attached.delete(tabId);
}

chrome.debugger.onDetach.addListener(src => { if (src.tabId) _attached.delete(src.tabId); });

// ── Message Router ───────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'ASK_AI')       { doAnswer(msg).then(sendResponse).catch(e => sendResponse({ ok:false, error: String(e.message||e) })); return true; }
  if (msg.action === 'ASK_ANSWER') { doAnswerLegacy(msg).then(sendResponse).catch(e => sendResponse({ error: String(e.message||e) })); return true; }
  if (msg.type === 'SUMMARIZE')    { doSummarize(msg).then(sendResponse).catch(e => sendResponse({ ok:false, error: String(e.message||e) })); return true; }
  if (msg.type === 'EMBED_TEXT')   { doEmbedText(msg).then(sendResponse).catch(e => sendResponse({ ok:false, error: String(e.message||e) })); return true; }
  if (msg.type === 'SEMANTIC_SEARCH') { doSemanticSearch(msg).then(sendResponse).catch(e => sendResponse({ ok:false, error: String(e.message||e) })); return true; }
  if (msg.type === 'GET_SETTINGS' || msg.action === 'GET_SETTINGS') { getSettings(sendResponse); return true; }
  if (msg.type === 'PING' || msg.action === 'PING') { sendResponse({ ok:true }); return true; }

  // CDP handlers — support both old (action:) and new (type:) message formats
  const cdpTabId = sender?.tab?.id;
  if (msg.type === 'CDP_START'  || msg.action === 'CDP_START')  { ensureAttached(cdpTabId).then(()=>sendResponse({ok:true})).catch(e=>sendResponse({ok:false,error:String(e)})); return true; }
  if (msg.type === 'CDP_CLICK'  || msg.action === 'CDP_CLICK')  { cdpClick(cdpTabId, msg.x, msg.y).then(sendResponse).catch(e=>sendResponse({ok:false,error:String(e)})); return true; }
  if (msg.type === 'CDP_TYPE'   || msg.action === 'CDP_TYPE')   { cdpType(cdpTabId, msg.text, msg.enter).then(sendResponse).catch(e=>sendResponse({ok:false,error:String(e)})); return true; }
  if (msg.type === 'CDP_KEY'    || msg.action === 'CDP_KEY')    { cdpKey(cdpTabId, msg.key, msg.ctrl).then(sendResponse).catch(e=>sendResponse({ok:false,error:String(e)})); return true; }
  if (msg.type === 'CDP_DRAG'   || msg.action === 'CDP_DRAG')   { cdpDrag(cdpTabId, msg.fromX, msg.fromY, msg.toX, msg.toY).then(sendResponse).catch(e=>sendResponse({ok:false,error:String(e)})); return true; }
  if (msg.type === 'CDP_END'    || msg.action === 'CDP_END')    { safeDetach(cdpTabId).then(()=>sendResponse({ok:true})).catch(e=>sendResponse({ok:false,error:String(e)})); return true; }

  // Learning loop (from old version)
  if (msg.action === 'STORE_ANSWER') {
    (async () => {
      try {
        const stored = await chrome.storage.local.get(['qaData']);
        const qaData = stored.qaData || [];
        const exists = qaData.some(p => textSimilarity(p.q, msg.question) > 0.85);
        if (!exists && msg.question && msg.answer) {
          qaData.push({ q: msg.question, a: msg.answer, source: 'learned' });
          await chrome.storage.local.set({ qaData });
        }
        sendResponse({ ok: true });
      } catch(e) { sendResponse({ error: e.message }); }
    })();
    return true;
  }

  // API key test (from old version)
  if (msg.action === 'TEST_KEYS') {
    (async () => {
      const results = {};
      if (msg.groqKey) {
        try { const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${msg.groqKey}` } }); results.groq = r.ok ? 'valid' : `HTTP ${r.status}`; }
        catch(e) { results.groq = 'error: ' + e.message; }
      }
      if (msg.openRouterKey) {
        try { const r = await fetch('https://openrouter.ai/api/v1/models', { headers: { Authorization: `Bearer ${msg.openRouterKey}` } }); results.openRouter = r.ok ? 'valid' : `HTTP ${r.status}`; }
        catch(e) { results.openRouter = 'error: ' + e.message; }
      }
      sendResponse(results);
    })();
    return true;
  }
});

// ── Settings ─────────────────────────────────────────────────────────────────
function getSettings(cb) {
  chrome.storage.local.get(null, d => {
    if (chrome.runtime.lastError) { cb({}); return; }
    if (!Array.isArray(d.qaData)) d.qaData = [];
    if (d.autoAnswer === undefined || d.autoAnswer === null) d.autoAnswer = false;
    cb(d);
  });
}

// ── Smart Model Selection (from new version) ─────────────────────────────────
// Picks the best available Groq model at runtime — adapts to API changes automatically
const QUIZ_MODELS = [
  'llama-3.3-70b-versatile',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'llama-3.1-70b-versatile',
  'deepseek-r1-distill-llama-70b',
  'llama-3.1-8b-instant'
];
const FAST_MODELS = ['llama-3.1-8b-instant', 'llama3-8b-8192'];

async function getGroqModel(apiKey, tier = 'quiz') {
  if (tier === 'quiz' && _quizModel) return _quizModel;
  if (tier === 'fast' && _fastModel) return _fastModel;
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: 'Bearer ' + apiKey } });
    if (res.ok) {
      const data = await res.json();
      const active = (data.data || [])
        .filter(m => m.active !== false && !/whisper|guard|tts|orpheus/i.test(m.id))
        .map(m => m.id);
      const preferred = tier === 'quiz' ? QUIZ_MODELS : FAST_MODELS;
      for (const id of preferred) {
        if (active.includes(id)) {
          if (tier === 'quiz') _quizModel = id; else _fastModel = id;
          return id;
        }
      }
      if (active.length > 0) {
        const m = active[0];
        if (tier === 'quiz') _quizModel = m; else _fastModel = m;
        return m;
      }
    }
  } catch(e) {}
  const fb = tier === 'quiz' ? 'llama-3.3-70b-versatile' : 'llama-3.1-8b-instant';
  if (tier === 'quiz') _quizModel = fb; else _fastModel = fb;
  return fb;
}

// ── Negation Detection (from old version — more patterns) ────────────────────
const NEGATION_WORDS = [
  /\bnot\b/i, /\bexcept\b/i, /\bfalse\b/i, /\bincorrect\b/i,
  /\bleast\b/i, /\bwrong\b/i, /\bcannot\b/i, /\bnever\b/i,
  /\bisn'?t\b/i, /\bwasn'?t\b/i, /\baren'?t\b/i, /\bunlike\b/i,
  /\bwithout\b/i, /\bexclude\b/i, /\bnone\b/i, /\bmisleading\b/i
];
function isNegationQuestion(q) { 
  // LLM will also check for negation in the prompt, but this regex is a fast pre-pass
  return NEGATION_WORDS.some(rx => rx.test(q)); 
}

// ── NEW version: ASK_AI handler — CONSENSUS VOTING for max accuracy ─────────
async function doAnswer(msg) {
  const { question, questionType, choices, sliderMin, sliderMax, sliderStep, sliderUnit, puzzleItems, kb, apiKey, openRouterKey, openRouterModel, groqKey, hfToken, hfModel } = msg;
  const negation = isNegationQuestion(question);
  const rag = await buildRagContext(question, choices, hfToken, hfModel);
  // Fall back to the raw notes only when nothing was retrieved and embeddings could not help
  const promptKB = rag && (rag.context || rag.client.semantic) ? '' : kb;
  const { system, user } = buildPrompt(question, questionType, choices, sliderMin, sliderMax, sliderStep, sliderUnit, puzzleItems, promptKB, negation, rag);

  const hasOR = !!openRouterKey;
  const hasGroq = !!(apiKey || groqKey);

  let result;

  // ── CONSENSUS MODE: Race both APIs, compare answers ───────────────────
  if (hasOR && hasGroq) {
    const runners = [
      callOpenRouter(openRouterKey, openRouterModel, system, user, 1000)
        .then(t => ({ text: t, source: 'OR' }))
        .catch(() => null),
      callGroq(apiKey || groqKey, system, user, 1000, 'quiz')
        .then(t => ({ text: t, source: 'GROQ' }))
        .catch(() => null)
    ];
    const settled = await Promise.allSettled(runners);
    const results = settled.map(s => s.status === 'fulfilled' ? s.value : null).filter(Boolean);

    if (results.length === 2) {
      const parsed = results.map(r => parseAIResponse(r.text, questionType, choices, sliderMin, sliderMax, sliderStep));

      // Check if both APIs agree
      const agree = answersAgree(parsed[0], parsed[1], questionType);
      
      // Accuracy Tie-breaker: If they disagree, but one matches RAG evidence, pick that one!
      let ragWinner = -1;
      if (!agree && !negation && rag?.context?.trim()) {
        const evidence = rag.context.toLowerCase();
        for (let i = 0; i < 2; i++) {
          const ans = String(parsed[i].answer || choices?.[parsed[i].index] || '').toLowerCase();
          if (ans.length > 2 && evidence.includes(ans.slice(0, 40))) {
            ragWinner = i;
            break;
          }
        }
      }

      if (agree) {
        result = (parsed[0].confidence || 0) >= (parsed[1].confidence || 0) ? parsed[0] : parsed[1];
        result.confidence = Math.max(result.confidence || 0.9, 0.94); // Consensus boost
        result._consensus = 'AGREE';
      } else if (ragWinner !== -1) {
        result = parsed[ragWinner];
        result.confidence = Math.max(result.confidence || 0.8, 0.88); // RAG alignment boost
        result._consensus = 'RAG_RESOLVED';
      } else {
        const better = (parsed[0].confidence || 0) >= (parsed[1].confidence || 0) ? parsed[0] : parsed[1];
        result = better;
        result.confidence = Math.min(result.confidence || 0.5, 0.50); // Disagreement penalty
        result._consensus = 'DISAGREE';
      }
    } else if (results.length === 1) {
      result = parseAIResponse(results[0].text, questionType, choices, sliderMin, sliderMax, sliderStep);
      result._consensus = 'SINGLE';
    } else {
      throw new Error('Both API calls failed');
    }
  }
  // ── SINGLE API MODE ──────────────────────────────────────────────────
  else {
    let raw;
    if (hasOR) {
      raw = await callOpenRouter(openRouterKey, openRouterModel, system, user, 1000);
    } else if (hasGroq) {
      raw = await callGroq(apiKey || groqKey, system, user, 1000, 'quiz');
    } else {
      throw new Error('No API key configured');
    }
    result = parseAIResponse(raw, questionType, choices, sliderMin, sliderMax, sliderStep);
    result._consensus = 'SINGLE';
  }

  // ── RAG Cross-Validation: boost/lower confidence based on evidence match ──
  if (rag) {
    result.rag = rag.client;
    if (rag.client.lowConfidence) {
      // No strong evidence → slightly lower confidence but don't destroy it
      result.confidence = Math.min(Number(result.confidence || 0.5), 0.60);
    } else if (!negation && rag.context?.trim()) {
      // Strong evidence found — check if it supports the chosen answer
      const evidenceText = rag.context.toLowerCase();
      const chosenAnswer = String(result.answer || choices?.[result.index] || '').toLowerCase();
      if (chosenAnswer.length > 2 && evidenceText.includes(chosenAnswer.slice(0, 30))) {
        // Evidence confirms LLM answer → boost confidence
        result.confidence = Math.max(result.confidence || 0.85, 0.93);
        result._ragMatch = true;
      }
    }
  }

  return { ok: true, result };
}

// Check if two API responses agree on the answer
function answersAgree(a, b, questionType) {
  const t = (questionType || '').replace('_quiz', '');
  if (t === 'multiple_choice' || t === 'true_false' || t === 'quiz') {
    return a.index === b.index;
  }
  if (t === 'multi_select' || t === 'multiple_select') {
    const aIdx = (a.indices || []).sort().join(',');
    const bIdx = (b.indices || []).sort().join(',');
    return aIdx === bIdx;
  }
  if (t === 'slider') {
    return a.numeric === b.numeric;
  }
  if (t === 'type_answer' || t === 'open_ended') {
    return textSimilarity(String(a.answer || ''), String(b.answer || '')) > 0.7;
  }
  if (t === 'puzzle' || t === 'jumble') {
    return JSON.stringify(a.order) === JSON.stringify(b.order);
  }
  return false;
}

// ── OLD version: ASK_ANSWER handler (WebSocket path) ─────────────────────────
async function doAnswerLegacy(msg) {
  const s = await new Promise(res => getSettings(res));
  const negation = isNegationQuestion(msg.question);

  // Build context-aware KB from stored notes + qaData
  const kb = buildKBFromSettings(s);
  const { system, user } = buildPrompt(
    msg.question, msg.type, msg.choices || [],
    msg.sliderConfig?.min ?? 0, msg.sliderConfig?.max ?? 100,
    msg.sliderConfig?.step ?? 1, msg.sliderConfig?.unit ?? '',
    [], kb, negation
  );

  let raw;
  // Race OpenRouter + Groq (from old version's raceAPIs)
  const runners = [];
  if (s.openRouterKey) runners.push(callOpenRouter(s.openRouterKey, s.openRouterModel, system, user, 300).then(t => ({ text: t, source: 'OR' })));
  if (s.groqKey || s.apiKey) runners.push(callGroq(s.groqKey || s.apiKey, system, user, 300, 'quiz').then(t => ({ text: t, source: 'GROQ' })));
  if (!runners.length) throw new Error('Add an API key in settings!');

  const winner = await Promise.any(runners);
  raw = winner.text;

  const ai = parseAIResponse(raw, msg.type, msg.choices || [], msg.sliderConfig?.min, msg.sliderConfig?.max, msg.sliderConfig?.step);
  return { ok: true, source: winner.source, ai };
}

function buildKBFromSettings(s) {
  const p = [];
  if (s.notes?.trim()) p.push(s.notes.trim());
  if (s.fileText?.trim()) p.push(s.fileText.trim());
  if (s.qaData?.length) p.push(s.qaData.filter(x => x?.q && x?.a).map(x => `Q:${x.q}\nA:${x.a}`).join('\n'));
  return p.join('\n\n').slice(0, 5000) || '';
}

// ── Unified Prompt Builder (BEST of both versions) ───────────────────────────
// --- RAG / Semantic study index -------------------------------------------------
async function doEmbedText(msg) {
  const stored = await readStorage(['hfToken', 'hfModel']);
  const token = (msg.hfToken || msg.token || stored.hfToken || '').trim();
  const model = (msg.hfModel || msg.model || stored.hfModel || HF_EMBED_MODEL_DEFAULT).trim();
  const texts = Array.isArray(msg.texts) ? msg.texts : [msg.text ?? msg.input ?? ''];
  if (!token) throw new Error('Add a HuggingFace token before building the study index.');

  const embeddings = [];
  for (const text of texts) {
    embeddings.push(await callHuggingFaceEmbedding(token, model, text));
  }
  return {
    ok: true,
    model,
    embedding: embeddings[0],
    embeddings,
    dimensions: embeddings[0]?.length || 0
  };
}

async function doSemanticSearch(msg) {
  const stored = await readStorage(['hfToken', 'hfModel']);
  const token = (msg.hfToken || msg.token || stored.hfToken || '').trim();
  const model = (msg.hfModel || msg.model || stored.hfModel || HF_EMBED_MODEL_DEFAULT).trim();
  const queryEmbedding = Array.isArray(msg.embedding)
    ? normalizeVector(msg.embedding)
    : await callHuggingFaceEmbedding(token, model, msg.query || msg.text || '');
  const hits = await searchStudyIndex(queryEmbedding, msg.topK || RAG_TOP_K, msg.minSimilarity ?? RAG_MIN_SIMILARITY);
  return { ok: true, model, hits: hits.map(sanitizeRagHit) };
}

// Hybrid retrieval: BM25 over the current notes, fused with embedding search when
// a HuggingFace token and a built index are available. Returns null without notes.
async function buildRagContext(question, choices, hfToken, hfModel) {
  const stored = await readStorage(['notes', 'fileText', 'qaData']);
  const chunks = buildStudyChunks(stored.notes, stored.fileText, stored.qaData);
  if (!chunks.length) return null;

  const token = (hfToken || '').trim();
  const model = (hfModel || HF_EMBED_MODEL_DEFAULT).trim();
  const lexical = bm25Search(chunks, question, choices);
  let dense = [], semantic = false, warning = '';

  if (token) {
    try {
      const liveIds = new Set(chunks.map(c => c.id));
      const records = (await readStudyChunks()).filter(r => r.model === model && liveIds.has(r.id));
      if (records.length) {
        const embedding = await withTimeout(
          callHuggingFaceEmbedding(token, model, buildSemanticQuery(question, choices)), RAG_EMBED_TIMEOUT_MS);
        dense = rankByEmbedding(records, embedding, 20, 0);
        semantic = true;
      } else warning = 'Study index not built; using keyword search only.';
    } catch (e) {
      warning = 'Embeddings unavailable; using keyword search only. ' + String(e.message || e);
    }
  }

  const { strong, topScore } = fuseHits(dense, lexical, {
    topK: RAG_TOP_K, minSimilarity: RAG_MIN_SIMILARITY, minCoverage: RAG_MIN_COVERAGE
  });
  return {
    context: strong.length ? formatRagEvidence(strong) : '',
    client: {
      used: true,
      semantic,
      model,
      lowConfidence: strong.length === 0,
      topScore: Number(topScore.toFixed(3)),
      warning,
      evidence: strong.map(sanitizeRagHit)
    }
  };
}

function withTimeout(promise, ms) {
  let tid;
  const timeout = new Promise((_, reject) => { tid = setTimeout(() => reject(new Error('Timed out')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(tid));
}

function buildSemanticQuery(question, choices) {
  const q = String(question || '').trim();
  const optionText = Array.isArray(choices) && choices.length
    ? '\nOptions:\n' + choices.map((c, i) => `${i}: ${c}`).join('\n')
    : '';
  return (q + optionText).slice(0, 1200);
}

function formatRagEvidence(hits) {
  return hits.map((hit, i) => {
    const lines = [`Evidence ${i + 1} | source: ${hit.source || 'notes'} | match: ${hit.score.toFixed(3)}`];
    if (hit.question) lines.push(`Q: ${hit.question}`);
    if (hit.answer) lines.push(`A: ${hit.answer}`);
    else lines.push(String(hit.text || '').slice(0, 900));
    return lines.join('\n');
  }).join('\n\n');
}

function sanitizeRagHit(hit) {
  return {
    id: hit.id,
    source: hit.source || 'notes',
    question: hit.question || '',
    answer: hit.answer || '',
    text: String(hit.text || '').replace(/\s+/g, ' ').trim().slice(0, 650),
    score: Number((hit.score || 0).toFixed(3))
  };
}

async function searchStudyIndex(queryEmbedding, topK, minSimilarity) {
  return rankByEmbedding(await readStudyChunks(), queryEmbedding, topK, minSimilarity);
}

function rankByEmbedding(records, queryEmbedding, topK, minSimilarity) {
  return records
    .filter(r => Array.isArray(r.embedding) && r.embedding.length > 8)
    .map(r => ({ ...r, score: cosineSimilarity(queryEmbedding, r.embedding) }))
    .filter(r => r.score >= minSimilarity)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

function openStudyDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(STUDY_DB_NAME, STUDY_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STUDY_STORE)) {
        const store = db.createObjectStore(STUDY_STORE, { keyPath: 'id' });
        store.createIndex('hash', 'hash', { unique: false });
        store.createIndex('source', 'source', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Unable to open study index.'));
  });
}

async function readStudyChunks() {
  const db = await openStudyDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STUDY_STORE, 'readonly');
    const req = tx.objectStore(STUDY_STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error('Unable to read study index.'));
    tx.oncomplete = () => db.close();
    tx.onerror = () => { try { db.close(); } catch {} };
  });
}

function readStorage(keys) {
  return new Promise(resolve => {
    try { chrome.storage.local.get(keys, d => resolve(d || {})); }
    catch { resolve({}); }
  });
}

async function callHuggingFaceEmbedding(token, model, text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) throw new Error('Cannot embed empty text.');

  const path = model.split('/').map(encodeURIComponent).join('/');
  const routerUrl = `${HF_ROUTER_ENDPOINT}${path}/pipeline/feature-extraction`;
  try {
    const data = await postEmbeddingRequest(routerUrl, token, { inputs: clean, normalize: true, truncate: true });
    return normalizeEmbeddingOutput(data);
  } catch (routerError) {
    const legacyUrl = `${HF_LEGACY_ENDPOINT}${path}`;
    try {
      const data = await postEmbeddingRequest(legacyUrl, token, { inputs: clean, options: { wait_for_model: true } });
      return normalizeEmbeddingOutput(data);
    } catch (legacyError) {
      throw new Error(`HuggingFace embedding failed: ${legacyError.message || routerError.message}`);
    }
  }
}

async function postEmbeddingRequest(url, token, body) {
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 30000);
  const res = await fetch(url, {
    method: 'POST',
    signal: ctrl.signal,
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify(body)
  });
  clearTimeout(tid);
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; }
  catch { data = text; }
  if (!res.ok) {
    const msg = typeof data === 'object' ? (data.error || data.message || JSON.stringify(data).slice(0, 120)) : String(data).slice(0, 120);
    throw new Error(`HTTP ${res.status}: ${msg}`);
  }
  if (data && typeof data === 'object' && data.error) throw new Error(data.error);
  return data;
}

function normalizeEmbeddingOutput(data) {
  if (data?.embedding) data = data.embedding;
  if (Array.isArray(data?.embeddings)) data = data.embeddings;
  if (!Array.isArray(data)) throw new Error('Embedding response was not an array.');

  if (typeof data[0] === 'number') return normalizeVector(data);

  if (Array.isArray(data[0]) && typeof data[0][0] === 'number') {
    return data.length === 1 ? normalizeVector(data[0]) : normalizeVector(meanPool(data));
  }

  if (Array.isArray(data[0]) && Array.isArray(data[0][0])) {
    return normalizeEmbeddingOutput(data[0]);
  }

  throw new Error('Embedding response had an unsupported shape.');
}

function meanPool(matrix) {
  const dims = matrix[0]?.length || 0;
  const out = new Array(dims).fill(0);
  let rows = 0;
  for (const row of matrix) {
    if (!Array.isArray(row) || row.length !== dims) continue;
    for (let i = 0; i < dims; i++) out[i] += Number(row[i]) || 0;
    rows++;
  }
  if (!rows) throw new Error('Embedding matrix was empty.');
  return out.map(v => v / rows);
}

function normalizeVector(vec) {
  const nums = vec.map(v => Number(v)).filter(v => Number.isFinite(v));
  if (nums.length < 16) throw new Error('Embedding vector was too small.');
  const norm = Math.sqrt(nums.reduce((sum, v) => sum + v * v, 0)) || 1;
  return nums.map(v => v / norm);
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0;
  const len = Math.min(a.length, b.length);
  if (!len) return 0;
  let dot = 0, am = 0, bm = 0;
  for (let i = 0; i < len; i++) {
    const av = Number(a[i]) || 0;
    const bv = Number(b[i]) || 0;
    dot += av * bv;
    am += av * av;
    bm += bv * bv;
  }
  const denom = Math.sqrt(am) * Math.sqrt(bm);
  return denom ? dot / denom : 0;
}

function buildPrompt(question, questionType, choices, sliderMin, sliderMax, sliderStep, sliderUnit, puzzleItems, kb, negation, rag) {
  // System prompt: accuracy-maximized with deep chain-of-thought
  let system = `You are a world-class quiz expert with encyclopedic knowledge. Your goal is MAXIMUM ACCURACY — never guess randomly.
RULES:
1. Respond ONLY with valid JSON.
2. In "thought", evaluate EACH option before deciding. Be thorough.
3. Set "confidence" honestly: 0.9+ only when certain, 0.5-0.7 when unsure, <0.5 when guessing.
4. If you recognize the topic from real knowledge, trust your knowledge.
5. NEVER pick an answer just because it "sounds right" — verify it logically.`;

  if (negation) system += '\n⚠️ NEGATION QUESTION: This asks for the FALSE/WRONG/INCORRECT/LEAST option. Identify all TRUE options first, then pick the one that does NOT belong.';

  // Inject study notes
  if (kb?.trim() && !kb.includes('(Use general knowledge)')) {
    system += `\n\n📚 STUDY NOTES (prefer these for specific facts from this course/topic):\n${kb.slice(0, 4000)}`;
  }

  if (rag?.context?.trim()) {
    system += `\n\n📖 STUDY EVIDENCE (retrieved from the student's notes):\n${rag.context.slice(0, 4200)}\n\nTRUST this evidence for topic-specific facts. If the evidence directly answers the question, use it. If it's tangential, use your general knowledge instead.`;
  } else if (rag?.client?.used) {
    system += '\n\n📖 Search found no strong matches in the study notes. Rely on your general knowledge.';
  }

  // Type-specific accuracy rules
  if (questionType === 'true_false') {
    system += '\nTRUE/FALSE RULES: Index 0 = True, Index 1 = False. State evidence FOR the statement, then AGAINST it, then decide.';
  } else if (questionType === 'multi_select' || questionType === 'multiple_select_quiz') {
    system += '\nMULTI-SELECT: Evaluate EACH option independently as true/false. Include ALL correct ones. Do not skip any.';
  } else if (questionType === 'slider') {
    system += `\nSLIDER: Return EXACT numeric answer in range [${sliderMin}, ${sliderMax}], step=${sliderStep}. Research the real number — no approximations.`;
  }

  // User prompt — force deeper reasoning per question type
  let user = `Question: ${question}\n`;

  switch(questionType) {
    case 'multiple_choice':
    case 'quiz':
      user += `\nOptions:\n${choices.map((c, i) => `${i}: ${c}`).join('\n')}`;
      user += `\n\nEvaluate EACH option, then pick the best one.`;
      user += `\nJSON: {"thought":"<evaluate each option: 0=..., 1=..., 2=..., 3=... then pick best>","index":<0-${choices.length-1}>,"answer":"<exact option text>","confidence":<0.0-1.0>}`;
      break;
    case 'true_false':
      user += `\n0: ${choices[0]||'True'}\n1: ${choices[1]||'False'}`;
      user += `\n\nState evidence FOR and AGAINST the statement, then decide.`;
      user += `\nJSON: {"thought":"<FOR: ... AGAINST: ... VERDICT: ...>","index":<0 or 1>,"answer":"True" or "False","confidence":<0.0-1.0>}`;
      break;
    case 'multi_select':
    case 'multiple_select_quiz':
      user += `\nOptions:\n${choices.map((c, i) => `${i}: ${c}`).join('\n')}`;
      user += `\n\nEvaluate each option as correct/incorrect independently.`;
      user += `\nJSON: {"thought":"<0=correct/wrong, 1=correct/wrong, ...>","indices":[<all correct indices>],"confidence":<0.0-1.0>}`;
      break;
    case 'type_answer':
    case 'open_ended':
      user += `\nProvide the shortest, most precise answer possible.`;
      user += `\nJSON: {"thought":"<reasoning>","answer":"<shortest correct answer>","confidence":<0.0-1.0>}`;
      break;
    case 'slider': {
      const unitStr = sliderUnit ? ` ${sliderUnit}` : '';
      user += `\nRange: ${sliderMin}${unitStr} to ${sliderMax}${unitStr}, step: ${sliderStep}`;
      user += `\nJSON: {"thought":"<what is the exact real-world number?>","numeric":<exact number>,"confidence":<0.0-1.0>}`;
      break;
    }
    case 'puzzle':
    case 'jumble': {
      const items = puzzleItems?.length ? puzzleItems : choices;
      user += `\nArrange in correct order:\n${items.map((c, i) => `${i}: ${c}`).join('\n')}`;
      user += `\nJSON: {"thought":"<reasoning about correct sequence>","order":["<item1>","<item2>",...],"confidence":<0.0-1.0>}`;
      break;
    }
    default:
      user += `\nJSON: {"thought":"<reasoning>","answer":"<text>","confidence":<0.0-1.0>}`;
  }

  return { system, user };
}

// ── Summarize (from new version) ─────────────────────────────────────────────
async function doSummarize(msg) {
  const fmts = {
    facts: 'List ALL key facts as bullet points (•).',
    qa: 'Write Q&A pairs:\nQ: question\nA: answer',
    both: 'KEY FACTS:\n• fact\n\nQ&A:\nQ: question\nA: answer'
  };
  const system = 'You are a study bot. Extract quiz notes from this transcript.';
  const user = `${fmts[msg.format] || fmts.facts}\n\nTRANSCRIPT:\n${(msg.transcript || '').slice(0, 10000)}`;
  const text = await callGroq(msg.apiKey, system, user, 1500, 'fast');
  return { ok: true, text };
}

// ── API Callers ───────────────────────────────────────────────────────────────
async function callGroq(apiKey, system, user, maxTokens, tier = 'quiz', attempt = 1) {
  const model = await getGroqModel(apiKey, tier);
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        temperature: 0.0,
        max_tokens: maxTokens
      })
    });
    clearTimeout(tid);
    if (!res.ok) {
      if (res.status === 429) throw new Error('Rate limit');
      if (attempt <= 2) { await sleep(400); return callGroq(apiKey, system, user, maxTokens, tier, attempt + 1); }
      throw new Error(`Groq HTTP ${res.status}`);
    }
    return (await res.json()).choices?.[0]?.message?.content?.trim() || '{}';
  } catch(e) {
    clearTimeout(tid);
    if (attempt <= 2 && !e.message?.includes('Rate limit')) { await sleep(400); return callGroq(apiKey, system, user, maxTokens, tier, attempt + 1); }
    throw e;
  }
}

async function callOpenRouter(key, model, system, user, maxTokens) {
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://kahoot.it',
        'X-Title': 'Kahoot Elite AI'
      },
      body: JSON.stringify({
        model: model || OPENROUTER_MODEL_DEFAULT,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        temperature: 0.0,
        max_tokens: maxTokens
      })
    });
    clearTimeout(tid);
    if (!res.ok) { const b = await res.text().catch(() => ''); throw new Error(`OR HTTP ${res.status}: ${b.slice(0,80)}`); }
    const json = await res.json();
    const text = json.choices?.[0]?.message?.content;
    if (!text) throw new Error('Blank OpenRouter response');
    return text;
  } finally { clearTimeout(tid); }
}

// ── JSON Parser + Validator (best of both) ────────────────────────────────────
function parseAIResponse(raw, questionType, choices, sliderMin, sliderMax, sliderStep) {
  let clean = (raw || '').replace(/```json\s*/gi, '').replace(/```\s*/gi, '').trim();
  let obj;
  try { obj = JSON.parse(clean); }
  catch(e) {
    const m = clean.match(/\{[\s\S]*\}/);
    if (m) {
      try { obj = JSON.parse(m[0]); }
      catch(e2) {
        // Try fixing common AI JSON mistakes
        try { obj = JSON.parse(m[0].replace(/,\s*}/g, '}').replace(/,\s*]/g, ']').replace(/'/g, '"')); }
        catch { obj = null; }
      }
    }
  }

  if (!obj) return { index: 0, answer: '', numeric: 0, confidence: 0.1 };

  const t = (questionType || '').replace('_quiz', '');

  // MCQ / True-False
  if (t === 'multiple_choice' || t === 'true_false' || t === 'quiz') {
    let idx = parseInt(obj.index);
    if (isNaN(idx) || idx < 0) idx = 0;
    if (choices?.length) idx = Math.min(idx, choices.length - 1);

    // Cross-validate: if index doesn't match answer text, find best match
    if (obj.answer && choices?.length) {
      const ansLower = String(obj.answer).toLowerCase().trim();
      const choiceAtIdx = (choices[idx] || '').toLowerCase().trim();
      if (textSimilarity(choiceAtIdx, ansLower) < 0.3) {
        let bestIdx = -1, bestScore = 0.5;
        for (let i = 0; i < choices.length; i++) {
          const sim = textSimilarity(choices[i].toLowerCase(), ansLower);
          if (sim > bestScore) { bestScore = sim; bestIdx = i; }
        }
        if (bestIdx !== -1) idx = bestIdx;
      }
    }
    return { index: idx, answer: obj.answer || (choices?.[idx] || ''), confidence: obj.confidence || 0.9 };
  }

  // Multi-Select
  if (t === 'multi_select' || t === 'multiple_select') {
    let arr = obj.indices;
    if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch {} }
    if (!Array.isArray(arr)) arr = [0];
    arr = [...new Set(arr.map(i => parseInt(i)).filter(i => !isNaN(i) && i >= 0 && (!choices?.length || i < choices.length)))];
    if (arr.length === 0) arr = [0];
    return { indices: arr, confidence: obj.confidence || 0.8 };
  }

  // Slider — snap to step, clamp to range
  if (t === 'slider') {
    let val = parseFloat(obj.numeric ?? obj.value ?? obj.answer ?? obj.choice);
    if (isNaN(val)) val = sliderMin ?? 0;
    const min = sliderMin ?? 0;
    const max = sliderMax ?? 100;
    const step = sliderStep ?? 1;
    // Snap to nearest valid step
    let snapped = Math.round((Math.max(min, Math.min(max, val)) - min) / step) * step + min;
    snapped = parseFloat(Math.max(min, Math.min(max, snapped)).toFixed(10));
    return { numeric: snapped, confidence: obj.confidence || 0.8 };
  }

  // Jumble / Puzzle
  if (t === 'jumble' || t === 'puzzle') {
    let order = obj.order || obj.sequence || obj.arrangement;
    if (typeof order === 'string') { try { order = JSON.parse(order); } catch {} }
    if (!Array.isArray(order)) order = choices?.map((_, i) => i) || [];
    return { order, confidence: obj.confidence || 0.7 };
  }

  // Open-ended / Type-answer
  if (t === 'open_ended' || t === 'type_answer') {
    return { answer: String(obj.answer || obj.text || obj.response || '').trim(), confidence: obj.confidence || 0.8 };
  }

  return obj;
}

// ── Text Similarity (from old version — better than new) ─────────────────────
function textSimilarity(a, b) {
  if (!a || !b) return 0;
  const na = a.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
  const nb = b.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
  if (na === nb) return 1.0;
  if (na.replace(/\s/g,'') === nb.replace(/\s/g,'')) return 1.0;
  const wordsA = na.split(/\s+/).filter(Boolean);
  const wordsB = nb.split(/\s+/).filter(Boolean);
  if (!wordsA.length || !wordsB.length) return 0;
  let matches = 0;
  for (const w of wordsA) if (wordsB.includes(w)) matches++;
  const overlap = matches / Math.max(wordsA.length, wordsB.length);
  const lenRatio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
  return overlap * 0.75 + lenRatio * 0.25;
}

// ── CDP Hardware Input ────────────────────────────────────────────────────────
async function cdpClick(tabId, x, y) {
  await ensureAttached(tabId);
  const rx = Math.round(x), ry = Math.round(y);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: rx, y: ry });
  await sleep(5);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: rx, y: ry, button: 'left', clickCount: 1 });
  await sleep(20);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: rx, y: ry, button: 'left', clickCount: 1 });
  return { ok: true };
}

async function cdpType(tabId, text, pressEnter) {
  await ensureAttached(tabId);
  if (text) { await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text: String(text) }); await sleep(10); }
  if (pressEnter) {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { type: 'keyUp',   key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  }
  return { ok: true };
}

async function cdpKey(tabId, key, ctrl) {
  await ensureAttached(tabId);
  const modifiers = ctrl ? 2 : 0;
  const vk = key === 'Backspace' ? 8 : key === 'Delete' ? 46 : key.toUpperCase().charCodeAt(0);
  const code = key === 'Backspace' ? 'Backspace' : key === 'Delete' ? 'Delete' : 'Key' + key.toUpperCase();
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, modifiers });
  await sleep(5);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { type: 'keyUp',   key, code, windowsVirtualKeyCode: vk, modifiers });
  return { ok: true };
}

async function cdpDrag(tabId, fromX, fromY, toX, toY) {
  await ensureAttached(tabId);
  const fx = Math.round(fromX), fy = Math.round(fromY), tx = Math.round(toX), ty = Math.round(toY);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: fx, y: fy });
  await sleep(10);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: fx, y: fy, button: 'left', clickCount: 1 });
  await sleep(30);
  for (let i = 1; i <= 10; i++) {
    const mx = Math.round(fx + (tx - fx) * (i / 10));
    const my = Math.round(fy + (ty - fy) * (i / 10));
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx, y: my, button: 'left' });
    await sleep(5);
  }
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx, y: ty, button: 'left', clickCount: 1 });
  return { ok: true };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
