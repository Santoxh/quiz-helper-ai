// ═══════════════════════════════════════════════════════════════════════════════
// popup.js v8.1 — Settings + Smart Notes Parser + Q&A Backend
// Fixed: API key persistence bug (nested async causing race with popup close)
// ═══════════════════════════════════════════════════════════════════════════════

const HF_EMBED_MODEL_DEFAULT = 'BAAI/bge-small-en-v1.5';
const STUDY_DB_NAME = 'kai-study-rag';
const STUDY_DB_VERSION = 1;
const STUDY_STORE = 'chunks';
const MAX_FILE_BYTES = 2 * 1024 * 1024;

document.addEventListener('DOMContentLoaded', () => {
  const fields = ['groqKey', 'openRouterKey', 'notes', 'hfToken', 'hfModel'];
  const bools = ['autoAnswer', 'humanDelay'];
  const selects = ['openRouterModel'];

  // ── Load saved settings ──────────────────────────────────────────────────
  chrome.storage.local.get(null, res => {
    if (chrome.runtime.lastError) {
      console.error('[KElite Popup] Load error:', chrome.runtime.lastError.message);
      return;
    }
    fields.forEach(f => {
      const el = document.getElementById(f);
      if (el && res[f] !== undefined && res[f] !== null) el.value = res[f];
    });
    const hfModelEl = document.getElementById('hfModel');
    if (hfModelEl && !hfModelEl.value) hfModelEl.value = HF_EMBED_MODEL_DEFAULT;
    bools.forEach(b => {
      const el = document.getElementById(b);
      if (el && res[b] !== undefined) el.checked = res[b];
    });
    selects.forEach(s => {
      const el = document.getElementById(s);
      if (el && res[s] !== undefined) el.value = res[s];
    });
    updateQAStats(res.qaData);
    updateIndexStats(res.studyIndex);
    updateFileStats(res.fileNames, res.fileText);
    // A saved model that is no longer offered leaves the select blank
    const modelEl = document.getElementById('openRouterModel');
    if (!modelEl.value) modelEl.selectedIndex = 0;
  });

  // ── Study files ──────────────────────────────────────────────────────────
  document.getElementById('studyFiles').addEventListener('change', async e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    try {
      if (files.reduce((s, f) => s + f.size, 0) > MAX_FILE_BYTES) throw new Error('Files are over 2 MB in total.');
      const texts = await Promise.all(files.map(f => f.text()));
      const fileText = texts.join('\n\n');
      const fileNames = files.map(f => f.name);
      await storageSet({ fileText, fileNames, studyIndexVersion: Date.now() });
      updateFileStats(fileNames, fileText);
      notifySettingsReload();
    } catch (err) {
      setFileStats('Could not load files: ' + (err.message || err), '#ef4444');
    }
  });

  document.getElementById('clearFiles').addEventListener('click', async () => {
    await storageSet({ fileText: '', fileNames: [], studyIndexVersion: Date.now() });
    updateFileStats([], '');
    notifySettingsReload();
  });

  function setFileStats(text, color) {
    const el = document.getElementById('fileStats');
    el.textContent = text;
    el.style.color = color;
  }

  function updateFileStats(names, text) {
    if (!text) { setFileStats('No study files loaded', '#64748b'); return; }
    setFileStats(`${(names || []).join(', ')} | ${text.length.toLocaleString()} characters`, '#10b981');
  }

  // ── Save ─────────────────────────────────────────────────────────────────
  // FIX: Use a single chrome.storage.local.set() call instead of nested
  // get→set to prevent the popup from closing before save completes.
  document.getElementById('save').addEventListener('click', async () => {
    const data = {};
    fields.forEach(f => {
      const el = document.getElementById(f);
      if (el) data[f] = el.value.trim();
    });
    if (!data.hfModel) data.hfModel = HF_EMBED_MODEL_DEFAULT;
    bools.forEach(b => {
      const el = document.getElementById(b);
      if (el) data[b] = el.checked;
    });
    selects.forEach(s => {
      const el = document.getElementById(s);
      if (el) data[s] = el.value;
    });

    // v8: Parse notes into structured Q&A pairs
    const parsedPairs = parseNotesToQA(data.notes);
    data.studyIndexVersion = Date.now(); // invalidates cached answers

    // Merge with existing learned answers (preserve the learning loop data)
    // FIX: Use promisified get + single set to avoid race condition
    try {
      const prev = await new Promise((resolve, reject) => {
        chrome.storage.local.get(['qaData'], result => {
          if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
          else resolve(result);
        });
      });
      const existingLearned = (prev.qaData || []).filter(p => p.source === 'learned');
      data.qaData = [...parsedPairs, ...existingLearned];
    } catch (e) {
      // If get fails, just use parsed pairs
      console.warn('[KElite Popup] Failed to load existing qaData:', e);
      data.qaData = parsedPairs;
    }

    // Single atomic save — this must complete even if popup is closing
    chrome.storage.local.set(data, () => {
      if (chrome.runtime.lastError) {
        console.error('[KElite Popup] Save error:', chrome.runtime.lastError.message);
        const status = document.getElementById('status');
        if (status) {
          status.textContent = '✗ Save failed!';
          status.className = 'status-err show';
          status.id = 'status';
        }
        return;
      }
      const status = document.getElementById('status');
      if (status) {
        const qaCount = parsedPairs.length;
        const learnedCount = (data.qaData || []).filter(p => p.source === 'learned').length;
        status.textContent = `✓ Saved! ${qaCount} Q&A parsed, ${learnedCount} learned`;
        status.className = 'status-ok show';
        status.id = 'status';
        setTimeout(() => status.classList.remove('show'), 3500);
      }
      updateQAStats(data.qaData);
      notifySettingsReload();
      console.log('[KElite Popup] Settings saved successfully. Keys:', 
        data.openRouterKey ? 'OR✓' : 'OR✗', 
        data.groqKey ? 'Groq✓' : 'Groq✗');
    });
  });

  // ── Test API Keys ────────────────────────────────────────────────────────
  document.getElementById('buildIndex').addEventListener('click', () => {
    buildStudyIndexFromPopup().catch(e => {
      const el = document.getElementById('indexStats');
      if (el) {
        el.textContent = 'Index build failed: ' + (e.message || e);
        el.style.color = '#ef4444';
      }
    });
  });

  document.getElementById('testKeys').addEventListener('click', () => {
    const groqKey = document.getElementById('groqKey').value.trim();
    const openRouterKey = document.getElementById('openRouterKey').value.trim();
    const resultsEl = document.getElementById('testResults');

    if (!groqKey && !openRouterKey) {
      resultsEl.innerHTML = '<span class="fail">Enter at least one API key first</span>';
      return;
    }

    resultsEl.textContent = 'Testing...';

    chrome.runtime.sendMessage({ action: 'TEST_KEYS', groqKey, openRouterKey }, res => {
      if (chrome.runtime.lastError) {
        resultsEl.innerHTML = '<span class="fail">Extension error — try reloading</span>';
        return;
      }
      const parts = [];
      if (res.openRouter) parts.push(`OR: <span class="${res.openRouter === 'valid' ? 'pass' : 'fail'}">${res.openRouter}</span>`);
      if (res.groq) parts.push(`Groq: <span class="${res.groq === 'valid' ? 'pass' : 'fail'}">${res.groq}</span>`);
      resultsEl.innerHTML = parts.join(' &nbsp;•&nbsp; ') || 'No keys to test';
    });
  });

  // ── Clear Learned Answers ────────────────────────────────────────────────
  document.getElementById('clearLearned').addEventListener('click', () => {
    chrome.storage.local.get(['qaData'], prev => {
      if (chrome.runtime.lastError) return;
      const kept = (prev.qaData || []).filter(p => p.source !== 'learned');
      chrome.storage.local.set({ qaData: kept }, () => {
        if (chrome.runtime.lastError) return;
        updateQAStats(kept);
        const status = document.getElementById('status');
        status.textContent = '✓ Learned answers cleared';
        status.className = 'status-ok show';
        status.id = 'status';
        setTimeout(() => status.classList.remove('show'), 2500);
      });
    });
  });

  // ── Q&A Stats Display ───────────────────────────────────────────────────
  function updateQAStats(qaData) {
    const el = document.getElementById('qaStats');
    if (!el) return;
    if (!qaData || qaData.length === 0) {
      el.textContent = 'No Q&A pairs stored';
      el.style.color = '#64748b';
      return;
    }
    const parsed = qaData.filter(p => p.source === 'parsed').length;
    const learned = qaData.filter(p => p.source === 'learned').length;
    const other = qaData.length - parsed - learned;
    const parts = [];
    if (parsed > 0) parts.push(`${parsed} from notes`);
    if (learned > 0) parts.push(`${learned} learned`);
    if (other > 0) parts.push(`${other} other`);
    el.textContent = `📚 ${qaData.length} Q&A pairs (${parts.join(', ')})`;
    el.style.color = '#10b981';
  }

  function updateIndexStats(index) {
    const el = document.getElementById('indexStats');
    if (!el) return;
    if (!index || !index.count) {
      el.textContent = 'Study index not built';
      el.style.color = '#64748b';
      return;
    }
    const builtAt = index.builtAt ? new Date(index.builtAt).toLocaleString() : 'unknown time';
    el.textContent = `${index.count} indexed chunks | ${index.model || HF_EMBED_MODEL_DEFAULT} | ${builtAt}`;
    el.style.color = '#10b981';
  }
});

async function buildStudyIndexFromPopup() {
  const btn = document.getElementById('buildIndex');
  const stats = document.getElementById('indexStats');
  const hfToken = document.getElementById('hfToken')?.value.trim() || '';
  const hfModel = document.getElementById('hfModel')?.value.trim() || HF_EMBED_MODEL_DEFAULT;
  const notes = document.getElementById('notes')?.value || '';

  if (!hfToken) throw new Error('Add a HuggingFace token first.');
  if (btn) btn.disabled = true;
  setIndexStats('Preparing study chunks...', '#94a3b8');

  try {
    const stored = await storageGet(['qaData', 'fileText']);
    const parsedPairs = parseNotesToQA(notes);
    const learnedPairs = (stored.qaData || []).filter(p => p?.source === 'learned');
    const qaData = [...parsedPairs, ...learnedPairs];
    const chunks = buildStudyChunks(notes, stored.fileText || '', qaData);

    if (!chunks.length) {
      await clearStudyIndex();
      const emptyIndex = { count: 0, model: hfModel, builtAt: Date.now(), embedded: 0, reused: 0 };
      await storageSet({ hfToken, hfModel, notes, qaData, studyIndex: emptyIndex, studyIndexVersion: Date.now() });
      setIndexStats('No notes or Q&A found to index.', '#f59e0b');
      notifySettingsReload();
      return;
    }

    const db = await openStudyDB();
    const existing = await getAllStudyRecords(db);
    const existingById = new Map(existing.map(r => [r.id, r]));
    const wantedIds = new Set();
    const now = Date.now();
    let embedded = 0;
    let reused = 0;

    try {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        wantedIds.add(chunk.id);
        const old = existingById.get(chunk.id);

        if (old?.embedding?.length && old.hash === chunk.hash && old.model === hfModel) {
          reused++;
        } else {
          setIndexStats(`Embedding ${i + 1}/${chunks.length}: ${chunk.source}`, '#38bdf8');
          const resp = await sendRuntimeMessage({
            type: 'EMBED_TEXT',
            hfToken,
            hfModel,
            text: chunk.answer ? `${chunk.question}\n${chunk.answer}` : chunk.text
          });
          await putStudyRecord(db, {
            ...chunk,
            embedding: resp.embedding,
            model: hfModel,
            updatedAt: now
          });
          embedded++;
        }
      }

      for (const old of existing) {
        if (!wantedIds.has(old.id)) await deleteStudyRecord(db, old.id);
      }
    } finally {
      db.close();
    }

    const studyIndex = { count: chunks.length, model: hfModel, builtAt: now, embedded, reused };
    await storageSet({ hfToken, hfModel, notes, qaData, studyIndex, studyIndexVersion: now });
    setIndexStats(`${chunks.length} indexed chunks | ${embedded} new | ${reused} reused`, '#10b981');
    notifySettingsReload();
  } finally {
    if (btn) btn.disabled = false;
    if (stats && stats.style.color !== 'rgb(239, 68, 68)') stats.style.color = stats.style.color || '#10b981';
  }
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

function getAllStudyRecords(db) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STUDY_STORE, 'readonly');
    const req = tx.objectStore(STUDY_STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error('Unable to read study index.'));
  });
}

function putStudyRecord(db, record) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STUDY_STORE, 'readwrite');
    tx.objectStore(STUDY_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Unable to write study index.'));
  });
}

function deleteStudyRecord(db, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STUDY_STORE, 'readwrite');
    tx.objectStore(STUDY_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Unable to delete stale study chunk.'));
  });
}

async function clearStudyIndex() {
  const db = await openStudyDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STUDY_STORE, 'readwrite');
    tx.objectStore(STUDY_STORE).clear();
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('Unable to clear study index.')); };
  });
}

function sendRuntimeMessage(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, resp => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else if (!resp?.ok) {
        reject(new Error(resp?.error || 'Background request failed.'));
      } else {
        resolve(resp);
      }
    });
  });
}

function storageGet(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, result => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve(result || {});
    });
  });
}

function storageSet(data) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(data, () => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve();
    });
  });
}

function setIndexStats(text, color) {
  const el = document.getElementById('indexStats');
  if (!el) return;
  el.textContent = text;
  if (color) el.style.color = color;
}

function notifySettingsReload() {
  try {
    chrome.tabs.query({ url: ['*://kahoot.it/*', '*://play.kahoot.it/*', '*://*.kahoot.it/*'] }, tabs => {
      for (const tab of tabs || []) {
        if (!tab.id) continue;
        chrome.tabs.sendMessage(tab.id, { type: 'RELOAD_SETTINGS' }, () => void chrome.runtime.lastError);
      }
    });
  } catch {}
}
