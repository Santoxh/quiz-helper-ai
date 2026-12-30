// rag.js — Pure retrieval logic: notes parsing, chunking, BM25 and rank fusion.
// Shared by background.js (importScripts), popup.html (<script>) and the Node tests.

// ═══════════════════════════════════════════════════════════════════════════════
// NOTES PARSER — Extracts structured Q&A pairs from free-form study text
// Supports 5 formats: Q/A pairs, arrows, term:definition, numbered, multi-line
// ═══════════════════════════════════════════════════════════════════════════════

function parseNotesToQA(text) {
  if (!text || !text.trim()) return [];
  const pairs = [];
  const seen = new Set();
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // ── Pattern 1: Same-line "Q: ... A: ..." ────────────────────────────
    const sameLine = line.match(/^(?:Q|Question)\s*[:.\-–]\s*(.+?)\s+(?:A|Answer|Ans)\s*[:.\-–]\s*(.+)$/i);
    if (sameLine) {
      addPair(sameLine[1], sameLine[2]);
      continue;
    }

    // ── Pattern 2: Multi-line "Q: ..." then "A: ..." ────────────────────
    const qOnly = line.match(/^(?:Q|Question)\s*\d*\s*[:.\-–]\s*(.+)$/i);
    if (qOnly && i + 1 < lines.length) {
      const nextLine = lines[i + 1];
      const aOnly = nextLine.match(/^(?:A|Answer|Ans)\s*[:.\-–]\s*(.+)$/i);
      if (aOnly) {
        addPair(qOnly[1], aOnly[1]);
        i++;  // skip the answer line
        continue;
      }
    }

    // ── Pattern 3: "Question? → answer" or "Question? => answer" ────────
    const questionArrow = line.match(/^(.+\?)\s*[→=>|]+\s*(.+)$/);
    if (questionArrow && questionArrow[1].length > 3 && questionArrow[2].length > 1) {
      addPair(questionArrow[1], questionArrow[2]);
      continue;
    }

    // ── Pattern 4: "Term = Definition" or "Term: Definition" ────────────
    // Requires both sides to have reasonable lengths, excludes URLs
    if (!line.match(/^https?:\/\//i)) {
      const termDef = line.match(/^([^:=]{3,60})\s*[=:]\s*(.{3,})$/);
      if (termDef) {
        const q = termDef[1].trim();
        const a = termDef[2].trim();
        // Skip if it looks like a key-value config (API keys, passwords, etc.)
        if (q.length >= 3 && a.length >= 2
            && !/key|password|token|secret|api|url|http/i.test(q)
            && !/^[a-zA-Z0-9_\-]{30,}$/.test(a)) {
          addPair(q, a);
          continue;
        }
      }
    }

    // ── Pattern 5: "1. Question? Answer" or "1) Question? Answer" ───────
    const numbered = line.match(/^\d+[.)]\s*(.+\?)\s+(.+)$/);
    if (numbered && numbered[1].length > 5 && numbered[2].length > 1) {
      addPair(numbered[1], numbered[2]);
      continue;
    }
  }

  function addPair(q, a) {
    const key = q.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    if (!seen.has(key) && q.trim() && a.trim()) {
      seen.add(key);
      pairs.push({ q: q.trim(), a: a.trim(), source: 'parsed' });
    }
  }

  return pairs;
}

function buildStudyChunks(notes, fileText, qaData) {
  const chunks = [];
  const seen = new Set();

  for (const pair of qaData || []) {
    if (!pair?.q || !pair?.a) continue;
    addChunk('qa', `Q: ${pair.q}\nA: ${pair.a}`, { question: pair.q, answer: pair.a });
  }

  for (const text of chunkPlainText(notes, 900)) addChunk('notes', text);
  for (const text of chunkPlainText(fileText, 900)) addChunk('file', text);

  function addChunk(source, text, meta = {}) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean.length < 8) return;
    const hash = hashText(`${source}|${clean}`);
    const id = `${source}:${hash}`;
    if (seen.has(id)) return;
    seen.add(id);
    chunks.push({
      id,
      source,
      text: clean.slice(0, 1500),
      question: meta.question || '',
      answer: meta.answer || '',
      hash
    });
  }

  return chunks;
}

function chunkPlainText(text, maxLen = 400) {
  const raw = String(text || '').trim();
  if (!raw) return [];

  // Step 1: Split on section headers (numbered sections, ALL CAPS lines, markdown headings)
  const sections = raw
    .split(/\n(?=\d+\.\s|[A-Z]{3,}[\s:]|#{1,3}\s)/)
    .map(s => s.trim())
    .filter(s => s.length > 10);

  // If no sections found, fall back to paragraph splitting
  const blocks = sections.length > 1 ? sections : raw.split(/\n{2,}/).map(s => s.trim()).filter(s => s.length > 10);

  const chunks = [];
  for (const block of blocks) {
    // Filter out junk lines (sponsor mentions, URLs, very short lines)
    const cleanBlock = block.split('\n')
      .filter(line => {
        const t = line.trim();
        if (t.length < 5) return false;
        // Skip sponsor/ad lines
        if (/^sponsors?\s*[→:=]/i.test(t)) return false;
        if (/^(ads?|advertisement)\s*[→:=]/i.test(t)) return false;
        return true;
      })
      .join('\n');

    if (cleanBlock.length < 10) continue;

    if (cleanBlock.length <= maxLen) {
      chunks.push(cleanBlock);
    } else {
      // Split long sections into overlapping windows
      const words = cleanBlock.split(/\s+/);
      const overlap = 15; // 15-word overlap between windows
      const windowWords = Math.floor(maxLen / 5); // ~80 words per window
      let i = 0;
      while (i < words.length) {
        const slice = words.slice(i, i + windowWords).join(' ');
        if (slice.length >= 20) chunks.push(slice);
        i += windowWords - overlap;
        if (i + overlap >= words.length) break;
      }
    }
  }
  return chunks;
}

function hashText(text) {
  let h = 2166136261;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

// ── Keyword retrieval (BM25) ─────────────────────────────────────────────────
const RAG_STOPWORDS = new Set(('a an and are as at be been by can did do does for from had has have how in is it its of on or ' +
  'that the their these this those to was were what when where which who whom whose why will with you your following').split(' '));

function ragTokens(text) {
  return (String(text || '').toLowerCase().normalize('NFKC').match(/[\p{L}\p{M}\p{N}]+/gu) || [])
    .filter(t => !RAG_STOPWORDS.has(t))
    .map(t => (t.length > 3 && /[^s]s$/.test(t) ? t.slice(0, -1) : t));
}

// Returns chunks matching the question, best first. `coverage` (0-1) is the
// IDF-weighted share of the question's terms found in the chunk. Answer options
// only nudge the ranking; they never count towards coverage.
function bm25Search(chunks, question, choices = [], topK = 20) {
  const qTerms = [...new Set(ragTokens(question))];
  if (!chunks.length || !qTerms.length) return [];
  const optTerms = [...new Set(ragTokens((choices || []).join(' ')))].filter(t => !qTerms.includes(t));

  const docs = chunks.map(chunk => {
    const tokens = ragTokens(chunk.text);
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    return { chunk, tf, len: tokens.length };
  });
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / docs.length || 1;
  const idf = new Map([...qTerms, ...optTerms].map(t => {
    const df = docs.filter(d => d.tf.has(t)).length;
    return [t, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))];
  }));
  const k1 = 1.2, b = 0.75;
  const termScore = (d, t) => {
    const f = d.tf.get(t) || 0;
    return f ? idf.get(t) * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / avgLen)) : 0;
  };
  const totalIdf = qTerms.reduce((s, t) => s + idf.get(t), 0) || 1;

  return docs.map(d => ({
    ...d.chunk,
    bm25: qTerms.reduce((s, t) => s + termScore(d, t), 0) + 0.3 * optTerms.reduce((s, t) => s + termScore(d, t), 0),
    coverage: qTerms.reduce((s, t) => s + (d.tf.has(t) ? idf.get(t) : 0), 0) / totalIdf
  })).filter(h => h.coverage > 0).sort((x, y) => y.bm25 - x.bm25).slice(0, topK);
}

// ── Reciprocal rank fusion ───────────────────────────────────────────────────
// A hit is "strong" when either retriever is confident in it on its own.
function fuseHits(dense, lexical, { topK = 5, minSimilarity = 0.5, minCoverage = 0.5 } = {}) {
  const byId = new Map();
  const add = (hits, apply) => hits.forEach((h, rank) => {
    const cur = byId.get(h.id) || { ...h, rrf: 0, similarity: 0, coverage: 0 };
    cur.rrf += 1 / (60 + rank);
    apply(cur, h);
    byId.set(h.id, cur);
  });
  add(dense, (cur, h) => { cur.similarity = h.score || 0; });
  add(lexical, (cur, h) => { cur.coverage = h.coverage || 0; });

  const all = [...byId.values()]
    .map(h => ({ ...h, score: Math.max(h.similarity, h.coverage) }))
    .sort((a, b) => b.rrf - a.rrf);
  const strong = all.filter(h => h.similarity >= minSimilarity || h.coverage >= minCoverage).slice(0, topK);
  return { strong, topScore: all.reduce((m, h) => Math.max(m, h.score), 0) };
}

if (typeof module !== 'undefined') {
  module.exports = { parseNotesToQA, buildStudyChunks, chunkPlainText, ragTokens, bm25Search, fuseHits };
}
