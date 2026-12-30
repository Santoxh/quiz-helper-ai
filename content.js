// content.js v12.0 — MERGED BEST OF BOTH VERSIONS
// Detection:   WebSocket (fires BEFORE question appears) + MutationObserver fallback
// Auto-Answer: CDP hardware clicks (reliable, works on all question types)
// Accuracy:    Answer cache, chain-of-thought prompts, smart model selection
// Slider:      React-compatible DOM injection via injected.js + step snapping
(function () {
  'use strict';
  if (!location.hostname.includes('kahoot')) return;

  const BLOCKED_PATHS = ['/getready','/result','/ranking','/podium','/lobby','/instructions'];

  // ── State ────────────────────────────────────────────────────────────────
  let settings = { autoAnswer: false, humanDelay: false, hfModel: 'BAAI/bge-small-en-v1.5' };
  let contextOK = true;
  let isExecuting = false;
  let lastQuestionKey = '';
  let sessionCount = 0;
  let hudMinimized = false;
  let settingsReady = Promise.resolve(settings);
  let uiReady = null;
  let pageHookInjected = false;
  let domObserverStarted = false;
  const seenPageEvents = new Set();
  const pageEventOrder = [];
  const answerCache = new Map(); // question text → { ai, pct } — instant re-answers

  // Kahoot color/shape definitions
  const MCQ_COLORS = ['#e23744','#1368ce','#ffa300','#26890c'];
  const MCQ_SHAPES = ['▲','◆','●','■'];
  const MCQ_POS    = ['TOP LEFT','TOP RIGHT','BOTTOM LEFT','BOTTOM RIGHT'];
  const TF_COLORS  = ['#1368ce','#e23744'];
  const TF_SHAPES  = ['◆','▲'];
  const TF_POS     = ['LEFT (BLUE)','RIGHT (RED)'];
  const TYPE_LABEL = {
    multiple_choice:'🔵 Quiz', true_false:'⚪ True/False', multi_select:'🟦 Multi-Select',
    multiple_select_quiz:'🟦 Multi-Select', type_answer:'⌨️ Type', open_ended:'⌨️ Open',
    slider:'🎚️ Slider', puzzle:'🧩 Puzzle', jumble:'🧩 Jumble', quiz:'🔵 Quiz'
  };

  // ── Utilities ────────────────────────────────────────────────────────────
  const sendMsg = (data) => new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(data, resp => {
        if (chrome.runtime.lastError) {
          const e = chrome.runtime.lastError.message || '';
          if (e.includes('context invalidated')) contextOK = false;
          reject(new Error(e));
        } else resolve(resp);
      });
    } catch(e) { contextOK = false; reject(e); }
  });

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const hasAnyAIKey = () => !!(settings?.apiKey || settings?.groqKey || settings?.openRouterKey);
  const log = (text, cls = '') => {
    console.log('[KAI]', text);
    try { sendMsg({ type: 'LOG', text: `[${new Date().toLocaleTimeString('en',{hour12:false})}] ${text}`, cls }).catch(()=>{}); } catch(e) {}
  };
  const escHtml = t => String(t).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

  function ensureUIReady() {
    if (!uiReady) {
      uiReady = (async () => {
        if (!document.body) {
          await new Promise(resolve => {
            if (document.body || document.readyState !== 'loading') { resolve(); return; }
            const done = () => resolve();
            document.addEventListener('DOMContentLoaded', done, { once: true });
            window.addEventListener('load', done, { once: true });
          });
        }
        KAI_UI.init();
        return true;
      })();
    }
    return uiReady;
  }

  function injectPageHook() {
    if (pageHookInjected) return;
    const root = document.head || document.documentElement;
    if (!root) { setTimeout(injectPageHook, 0); return; }
    const s = document.createElement('script');
    s.src = chrome.runtime.getURL('injected.js');
    s.dataset.kaiInjected = '1';
    s.onload = () => s.remove();
    root.appendChild(s);
    pageHookInjected = true;
  }

  // Inject as early as possible so WebSocket hooks win before render-time fallback.
  injectPageHook();

  function startDomObserver() {
    if (domObserverStarted || !document.documentElement) return;
    domObserver.observe(document.documentElement, { childList: true, subtree: true });
    domObserverStarted = true;
  }

  // ── HUD ──────────────────────────────────────────────────────────────────
  class KAI_UI {
    static init() {
      if (document.getElementById('kai-hud')) return;
      const el = document.createElement('div'); el.id = 'kai-hud';
      el.innerHTML = `
        <div id="kai-head">
          <span class="kai-logo">🎯</span>
          <span id="kai-title">KAHOOT AI</span>
          <span id="kai-type-tag" style="display:none"></span>
          <span id="kai-auto-pill" data-on="0">MANUAL</span>
          <span id="kai-badge" data-s="idle">READY</span>
          <button id="kai-minimize-btn" title="Minimize">−</button>
        </div>
        <div id="kai-body">
          <div id="kai-question"></div>
          <div id="kai-thinking"><div class="kai-spin"></div><span>AI thinking...</span></div>
          <div id="kai-answer-wrap"></div>
          <div id="kai-big-answer">
            <div id="kai-big-answer-label">ANSWER</div>
            <div id="kai-big-answer-text"></div>
            <div id="kai-big-answer-sub"></div>
          </div>
          <div id="kai-evidence"></div>
          <div id="kai-footer">
            <span id="kai-conf-label">CONF</span>
            <div id="kai-bar-bg"><div id="kai-bar"></div></div>
            <span id="kai-conf-pct"></span>
          </div>
          <div id="kai-status">
            <span id="kai-status-left">Watching...</span>
            <span id="kai-timing"></span>
          </div>
        </div>`;
      document.body.appendChild(el);

      // Drag
      let dragging = false, ox = 0, oy = 0;
      const head = document.getElementById('kai-head');
      head.addEventListener('mousedown', e => { if(e.target.tagName==='BUTTON')return; dragging=true; ox=e.clientX-el.getBoundingClientRect().left; oy=e.clientY-el.getBoundingClientRect().top; e.preventDefault(); });
      document.addEventListener('mousemove', e => { if(!dragging)return; el.style.right='auto'; el.style.bottom='auto'; el.style.left=Math.max(0,Math.min(window.innerWidth-el.offsetWidth,e.clientX-ox))+'px'; el.style.top=Math.max(0,Math.min(window.innerHeight-el.offsetHeight,e.clientY-oy))+'px'; });
      document.addEventListener('mouseup', () => dragging=false);

      // Minimize
      const minBtn = document.getElementById('kai-minimize-btn'), body = document.getElementById('kai-body');
      minBtn.addEventListener('click', e => { e.stopPropagation(); hudMinimized=!hudMinimized; body.style.display=hudMinimized?'none':''; minBtn.textContent=hudMinimized?'+':'−'; });
    }

    static updateAutoPill() {
      const pill = document.getElementById('kai-auto-pill'); if (!pill) return;
      pill.dataset.on = settings.autoAnswer ? '1' : '0';
      pill.textContent = settings.autoAnswer ? '⚡AUTO' : 'MANUAL';
    }

    static idle()        { this.setBadge('idle','READY'); this.setType(''); this.setQ('Watching for questions...'); this.clearAns(); this.setFooter(0,''); this.setStatus(`Waiting | Q:${sessionCount}`); }
    static error(m)      { this.setBadge('error','✗ ERR'); this.clearAns(); this.setStatus(String(m).slice(0,55)); }
    static thinking(q,t) { this.setBadge('thinking','⟳ AI'); this.setType(TYPE_LABEL[t]||''); this.setQ(q); this.clearAns(); document.getElementById('kai-thinking').className='on'; this.setStatus('AI thinking...'); }
    static rateLimit()   { this.setBadge('warn','⏳ WAIT'); this.setStatus('Rate limited — waiting 8s…'); }

    static showMCQ(q, choices, pickIndices, pct, timing, type) {
      this.setBadge('done','✓ ANSWER'); this.setType(TYPE_LABEL[type]||''); this.setQ(q); this.clearAns();
      const isTF = type==='true_false', colors=isTF?TF_COLORS:MCQ_COLORS, shapes=isTF?TF_SHAPES:MCQ_SHAPES, positions=isTF?TF_POS:MCQ_POS;
      const w = document.getElementById('kai-answer-wrap'); w.innerHTML = '';
      const indices = Array.isArray(pickIndices) ? pickIndices : [pickIndices];
      indices.forEach(pickIdx => {
        const color=colors[pickIdx]||'#7c3aed', shape=shapes[pickIdx]||'●', label=choices[pickIdx]||'?', num=pickIdx+1, pos=positions[pickIdx]||'';
        const card = document.createElement('div'); card.className='kai-answer-card'; card.style.background=color;
        card.innerHTML=`<div class="kai-card-top"><span class="kai-card-shape">${shape}</span><span class="kai-card-pos">${pos}</span><span class="kai-card-num">#${num}</span></div><div class="kai-card-text">${escHtml(label)}</div>`;
        w.appendChild(card);
      });
      const total = Math.min(choices.length, 4);
      if (total >= 2) {
        const grid = document.createElement('div'); grid.className='kai-pos-grid';
        for (let i = 0; i < total; i++) {
          const isPicked = indices.includes(i);
          const cell = document.createElement('div'); cell.className='kai-pos-cell'+(isPicked?' active':'');
          if (isPicked) { cell.style.background=colors[i]||'#7c3aed'; cell.style.borderColor=colors[i]||'#7c3aed'; }
          cell.innerHTML=`<span class="kai-pos-shape">${shapes[i]||'●'}</span><span class="kai-pos-label">${escHtml((choices[i]||'').slice(0,14))}</span>`;
          grid.appendChild(cell);
        }
        w.appendChild(grid);
      }
      this.setFooter(pct, timing); this.setStatus(`Answered: ${indices.map(i=>'#'+(i+1)).join(', ')} | Q:${sessionCount}`);
    }

    static showBig(q, ans, pct, timing, label, sub) {
      this.setBadge('done','✓ ANSWER'); this.setQ(q); this.clearAns();
      const ba = document.getElementById('kai-big-answer');
      if (ba) { document.getElementById('kai-big-answer-label').textContent=label; document.getElementById('kai-big-answer-text').textContent=ans; document.getElementById('kai-big-answer-sub').textContent=sub||''; ba.className='on'; }
      this.setFooter(pct, timing); this.setStatus(`Answer ready | Q:${sessionCount}`);
    }

    static showSlider(q, ai, min, max, pct, timing) {
      const val = ai.numeric ?? parseFloat(ai.answer) ?? 0;
      this.setType(TYPE_LABEL['slider']);
      this.showBig(q, String(val), pct, timing, '🎚️ SLIDE TO', (min!=null&&max!=null)?`Range: ${min}–${max}`:'');
      if (min!=null && max!=null) {
        const w = document.getElementById('kai-answer-wrap');
        const pctPos = Math.round(((val-min)/(max-min))*100);
        w.innerHTML = `<div class="kai-slider-wrap"><div class="kai-slider-track"><div class="kai-slider-fill" style="width:${Math.min(100,Math.max(0,pctPos))}%"></div><div class="kai-slider-thumb" style="left:${Math.min(100,Math.max(0,pctPos))}%"></div></div><div class="kai-slider-labels"><span>${min}</span><span>${max}</span></div></div>`;
      }
    }

    static showPuzzle(q, order, items, pct, timing) {
      this.setBadge('done','✓ PUZZLE'); this.setType(TYPE_LABEL['puzzle']); this.setQ(q); this.clearAns();
      const w = document.getElementById('kai-answer-wrap'); w.innerHTML = '';
      (order.length ? order : items).forEach((t, i) => {
        const row = document.createElement('div'); row.className='kai-choice';
        row.innerHTML=`<span class="kai-num-badge" style="background:#7c3aed">${i+1}</span><span class="kai-choice-text">${escHtml(String(t))}</span>`;
        w.appendChild(row);
      });
      this.setFooter(pct, timing); this.setStatus('Puzzle order | Q:'+sessionCount);
    }

    static showEvidence(rag) {
      const el = document.getElementById('kai-evidence');
      if (!el) return;
      el.innerHTML = '';
      el.className = '';
      if (!rag?.used) return;

      el.className = 'kai-evidence' + (rag.lowConfidence ? ' warn' : '');
      const score = Math.round((rag.topScore || 0) * 100);
      const title = rag.lowConfidence ? 'Study match uncertain' : 'Study evidence';
      const items = Array.isArray(rag.evidence) ? rag.evidence : [];

      const rows = items.length ? items.map((hit, i) => {
        const label = hit.source === 'qa' ? 'Q&A' : 'Note';
        const main = hit.answer ? `${hit.question ? hit.question + ' -> ' : ''}${hit.answer}` : hit.text;
        return `<div class="kai-evidence-row"><div class="kai-evidence-meta">${escHtml(label)} ${i + 1} &middot; ${Math.round((hit.score || 0) * 100)}%</div><div class="kai-evidence-text">${escHtml(main || 'No preview')}</div></div>`;
      }).join('') : '<div class="kai-evidence-empty">No indexed note matched this question.</div>';

      el.innerHTML = `<div class="kai-evidence-head"><span>${title}</span><strong>${score}%</strong></div>${rows}${rag.warning ? `<div class="kai-evidence-empty">${escHtml(String(rag.warning).slice(0, 160))}</div>` : ''}`;
    }

    static setBadge(s,t)  { const b=document.getElementById('kai-badge'); if(b){b.dataset.s=s;b.textContent=t;} }
    static setType(t)     { const el=document.getElementById('kai-type-tag'); if(el){el.textContent=t;el.style.display=t?'inline':'none';} }
    static setQ(t)        { const el=document.getElementById('kai-question'); if(el) el.textContent=t||''; }
    static setFooter(pct,tim) { const b=document.getElementById('kai-bar'),pe=document.getElementById('kai-conf-pct'),te=document.getElementById('kai-timing'); if(b){b.style.width=Math.min(100,pct)+'%';} if(pe)pe.textContent=pct?pct+'%':''; if(te)te.textContent=tim||''; }
    static setStatus(l)   { const sl=document.getElementById('kai-status-left'); if(sl) sl.textContent=l||''; }
    static clearAns()     { const wrap=document.getElementById('kai-answer-wrap'); if(wrap) wrap.innerHTML=''; const big=document.getElementById('kai-big-answer'); if(big) big.className=''; const thinking=document.getElementById('kai-thinking'); if(thinking) thinking.className=''; const ev=document.getElementById('kai-evidence'); if(ev){ ev.innerHTML=''; ev.className=''; } }
  }

  // ── Button Finders ───────────────────────────────────────────────────────
  function isTimerOrUI(el) {
    const txt = (el.textContent||'').toLowerCase().trim();
    return txt.includes('seconds left')||txt.includes('time remaining')||/^\d+$/.test(txt);
  }

  function extractText(btn) {
    try {
      const labeled = btn.matches?.('[aria-label]') ? btn : btn.querySelector('[aria-label]');
      if (labeled?.getAttribute('aria-label')?.trim().length > 1) return labeled.getAttribute('aria-label').trim();
      const textEl = btn.querySelector('[data-functional-selector*="text"]');
      if (textEl?.textContent?.trim().length > 0) return textEl.textContent.trim();
      const inner = btn.innerText?.trim();
      if (inner?.length > 0) return dedupe(inner);
      return dedupe(btn.textContent.trim());
    } catch(e) { return btn.textContent?.trim() || ''; }
  }

  function dedupe(text) {
    if (!text || text.length < 4) return text;
    for (let len = 2; len <= text.length / 2; len++) {
      const unit = text.slice(0, len);
      let rep = ''; while (rep.length < text.length) rep += unit;
      if (rep.slice(0, text.length) === text) return unit;
    }
    return text;
  }

  function findAnswerButtons() {
    // Strategy 1: data-functional-selector
    const fastSels = ['[data-functional-selector^="answer-"]','[data-functional-selector*="answer"]','button[class*="AnswerButton"]','[class*="answer-button"]'];
    for (const s of fastSels) {
      try {
        const f = [...document.querySelectorAll(s)].filter(b => b.offsetParent && !isTimerOrUI(b) && b.getBoundingClientRect().height > 25);
        if (f.length >= 2) return f;
      } catch(e) {}
    }
    // Strategy 2: Kahoot color matching
    try {
      const K_RGB = [[226,55,68],[226,27,60],[19,104,206],[21,100,206],[255,163,0],[216,158,0],[255,166,2],[38,137,12],[41,142,13]];
      const cBtns = [...document.querySelectorAll('div,button,li,span')].filter(el => {
        if (!el.offsetParent || el.closest('#kai-hud') || isTimerOrUI(el)) return false;
        const r = el.getBoundingClientRect(); if (r.width < 60 || r.height < 25) return false;
        const bg = window.getComputedStyle(el).backgroundColor;
        const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return false;
        return K_RGB.some(kc => Math.abs(m[1]-kc[0])<15 && Math.abs(m[2]-kc[1])<15 && Math.abs(m[3]-kc[2])<15);
      });
      const deduped = cBtns.filter(el => !cBtns.some(o => o !== el && o.contains(el)));
      if (deduped.length >= 2 && deduped.length <= 6) return deduped.sort((a,b) => a.getBoundingClientRect().top-b.getBoundingClientRect().top || a.getBoundingClientRect().left-b.getBoundingClientRect().left);
    } catch(e) {}
    return [];
  }

  function findSubmitButton() {
    const sels = [
      '[data-functional-selector="multi-select-submit-button"]',
      '[data-functional-selector="submit-answer-button"]',
      '[data-functional-selector="slider-submit"]',
      '[data-functional-selector*="submit"]',
      'button[class*="submit" i]','button[class*="confirm" i]','[class*="SubmitAnswer"]'
    ];
    for (const s of sels) {
      try { const btn = document.querySelector(s); if (btn?.offsetParent && !btn.disabled) return btn; } catch(e) {}
    }
    for (const btn of document.querySelectorAll('button')) {
      const t = btn.textContent.trim().toLowerCase();
      if (['submit','confirm','done','check'].includes(t) && !btn.disabled && btn.offsetParent) return btn;
    }
    return null;
  }

  function findSliderInput() {
    const sels = ['input[data-functional-selector="slider-scale"]','[data-functional-selector*="slider"] input','[class*="SliderQuestion"] input','input[type="range"]'];
    for (const s of sels) { try { const el = document.querySelector(s); if (el?.offsetParent) return el; } catch(e) {} }
    return null;
  }

  // ── CDP Auto-Click Engine ────────────────────────────────────────────────
  const KahootEngine = {
    async clickChoices(indices) {
      if (!indices?.length) return false;
      const btns = findAnswerButtons();
      let clicks = 0;
      for (const idx of indices) {
        if (idx < btns.length && btns[idx]?.offsetParent) {
          const r = btns[idx].getBoundingClientRect();
          const res = await sendMsg({ type: 'CDP_CLICK', x: r.left+r.width/2, y: r.top+r.height/2 });
          if (res?.ok) clicks++;
          await sleep(200);
        }
      }
      if (clicks > 0) log(`✓ Clicked ${clicks} choice(s) via CDP`, 's');
      return clicks > 0;
    },

    async clickSubmit() {
      const btn = findSubmitButton();
      if (btn?.offsetParent && !btn.disabled) {
        const r = btn.getBoundingClientRect();
        await sendMsg({ type: 'CDP_CLICK', x: r.left+r.width/2, y: r.top+r.height/2 });
        log('✓ Submit clicked via CDP', 's');
        return true;
      }
      return false;
    },

    async typeText(text) {
      const sels = ['[data-functional-selector="type-answer-input"]','[data-functional-selector="text-answer-input"]','[class*="TypeAnswer"] input','input[type="text"]'];
      let input = null;
      for (const s of sels) { const el = document.querySelector(s); if (el?.offsetParent) { input = el; break; } }
      if (!input) return false;
      const r = input.getBoundingClientRect();
      await sendMsg({ type: 'CDP_CLICK', x: r.left+r.width/2, y: r.top+r.height/2 });
      await sleep(100);
      try { const nv = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value')?.set; if(nv) nv.call(input,''); else input.value=''; } catch(e) {}
      const tRes = await sendMsg({ type: 'CDP_TYPE', text, enter: false });
      if (!tRes?.ok) return false;
      await sleep(300);
      if (!(await this.clickSubmit())) await sendMsg({ type: 'CDP_TYPE', text: '', enter: true });
      log('✓ Typed answer via CDP', 's');
      return true;
    },

    // ── SLIDER FIX: React-compatible DOM injection ────────────────────────
    async setSlider(value, sliderConfig) {
      // PRIMARY: fire into injected.js (PAGE world) which has React fiber access
      // injected.js handles: native setter + input/change/mouseup events + React fiber onChange + submit
      window.dispatchEvent(new CustomEvent('kai:setSliderDOM', { detail: { value } }));
      log(`🎚️ Slider: dispatched DOM injection with value ${value}`, 's');
      await sleep(800); // wait for React update + submit in injected.js

      // FALLBACK: direct DOM attempt from isolated world (limited but worth trying)
      const s = findSliderInput();
      if (s?.offsetParent) {
        const min  = parseFloat(s.min)  || sliderConfig?.min || 0;
        const max  = parseFloat(s.max)  || sliderConfig?.max || 100;
        const step = parseFloat(s.step) || sliderConfig?.step || 1;
        let snapped = Math.round((Math.max(min,Math.min(max,value))-min)/step)*step+min;
        snapped = parseFloat(Math.max(min,Math.min(max,snapped)).toFixed(10));
        const nv = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value')?.set;
        if (nv) nv.call(s, snapped); else s.value = snapped;
        s.dispatchEvent(new InputEvent('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(400);
        await this.clickSubmit();
      }
      return true;
    }
  };

  // ── Settings + KB Builder ────────────────────────────────────────────────
  function buildKB() {
    const p = [];
    if (settings.notes?.trim()) p.push(settings.notes.trim());
    if (settings.fileText?.trim()) p.push(settings.fileText.trim());
    if (settings.qaData?.length) p.push(settings.qaData.filter(x=>x?.q&&x?.a).map(x=>`Q:${x.q}\nA:${x.a}`).join('\n'));
    return p.join('\n\n').slice(0, 5000) || '(Use general knowledge)';
  }

  async function loadSettings() {
    return new Promise(resolve => {
      try {
        chrome.storage.local.get(null, d => {
          if (chrome.runtime.lastError) { resolve(settings); return; }
          if (d.autoAnswer !== undefined) d.autoAnswer = !!d.autoAnswer;
          settings = { ...settings, ...d };
          resolve(settings);
        });
      } catch(e) { resolve(settings); }
    });
  }

  // ── Core Answer Flow ─────────────────────────────────────────────────────
  async function handleQuestion(q) {
    if (isExecuting || !contextOK) return;
    await settingsReady;
    if (!hasAnyAIKey()) return;
    await ensureUIReady();

    // Build dedup key — type + text + choices signature
    const choiceSig = q.choices?.length ? `${q.choices.length}|${(q.choices[0]||'').slice(0,20)}` : '';
    const qKey = `${q.type}||${(q.text||q.title||'').slice(0,100)}||${choiceSig}`;
    if (qKey === lastQuestionKey) return;
    lastQuestionKey = qKey;
    isExecuting = true;

    // Normalize question text field (WS fires q.title, DOM fires q.text)
    if (!q.text && q.title) q.text = q.title;
    if (!q.text) { isExecuting = false; return; }

    try {
      // Short wait on MCQ if choices aren't loaded yet
      if ((q.type==='multiple_choice'||q.type==='true_false'||q.type==='quiz') && (!q.choices || q.choices.length < 2)) {
        await sleep(250);
        // Re-detect from DOM for choices
        const fromDOM = KahootDetector.detect();
        if (fromDOM?.choices?.length >= 2) q.choices = fromDOM.choices;
        if (!q.choices || q.choices.length < 2) { lastQuestionKey = ''; isExecuting = false; return; }
      }

      // Answer cache — instant response for repeated questions
      const cacheKey = `${q.type}||${q.text.trim().toLowerCase()}||${JSON.stringify(q.choices || [])}||${settings.studyIndexVersion || 0}`;
      if (answerCache.has(cacheKey)) {
        const { ai, pct } = answerCache.get(cacheKey);
        log(`⚡ Cache hit: "${q.text.slice(0,50)}"`, 's');
        renderAnswer(q, ai, pct, 0, true);
        if (settings.autoAnswer) await maybeAutoAct(q, ai, pct);
        return;
      }

      KAI_UI.thinking(q.text, q.type);
      const t0 = Date.now();
      const kb = buildKB();

      // Send to background for AI answering
      const resp = await sendMsg({
        type: 'ASK_AI',
        apiKey: settings.apiKey,
        openRouterKey: settings.openRouterKey,
        openRouterModel: settings.openRouterModel,
        groqKey: settings.groqKey,
        hfToken: settings.hfToken,
        hfModel: settings.hfModel,
        question: q.text,
        questionType: q.type,
        choices: q.choices || [],
        sliderMin: q.sliderConfig?.min ?? q.sliderMin ?? 0,
        sliderMax: q.sliderConfig?.max ?? q.sliderMax ?? 100,
        sliderStep: q.sliderConfig?.step ?? q.sliderStep ?? 1,
        sliderUnit: q.sliderConfig?.unit ?? q.sliderUnit ?? '',
        puzzleItems: q.puzzleItems || [],
        numCorrect: q.numCorrect || null,
        kb
      });

      if (!resp?.ok) {
        if ((resp?.error||'').toLowerCase().includes('rate limit')) {
          KAI_UI.rateLimit(); await sleep(8000); lastQuestionKey = ''; return;
        }
        throw new Error(resp?.error || 'AI failed');
      }

      const ai = resp.result;
      const ms = Date.now() - t0;
      const pct = Math.round((ai.confidence || 0.9) * 100);

      // Validate index bounds
      if (typeof ai.index === 'number' && q.choices?.length) {
        ai.index = Math.max(0, Math.min(ai.index, q.choices.length - 1));
      }

      sessionCount++;
      answerCache.set(cacheKey, { ai, pct });
      renderAnswer(q, ai, pct, ms, false);

      // v12.2: Confidence-gated auto-submit — accuracy > speed
      if (settings.autoAnswer) await maybeAutoAct(q, ai, pct);

    } catch(e) {
      log('Error: ' + e.message, 'e');
      KAI_UI.error(e.message);
      lastQuestionKey = '';
    } finally {
      setTimeout(() => { isExecuting = false; }, 300);
    }
  }

  function renderAnswer(q, ai, pct, ms, cached) {
    const timing = cached ? '⚡cache' : `${ms}ms`;
    // Build consensus tag for display
    const conTag = ai._consensus === 'AGREE' ? ' ✓✓' : ai._consensus === 'RAG_RESOLVED' ? ' 📖✓' : ai._consensus === 'DISAGREE' ? ' ⚠️' : '';
    const ragTag = ai._ragMatch ? ' 📖' : '';
    const fullTiming = `${timing}${conTag}${ragTag}`;

    switch(q.type) {
      case 'multiple_choice': case 'true_false': case 'quiz':
        KAI_UI.showMCQ(q.text, q.choices, [ai.index], pct, fullTiming, q.type); break;
      case 'multi_select': case 'multiple_select_quiz':
        KAI_UI.showMCQ(q.text, q.choices, ai.indices||[ai.index], pct, fullTiming, q.type); break;
      case 'type_answer': case 'open_ended':
        KAI_UI.showBig(q.text, String(ai.answer||''), pct, fullTiming, '⌨️ TYPE THIS', ''); break;
      case 'slider':
        KAI_UI.showSlider(q.text, ai, q.sliderConfig?.min??q.sliderMin, q.sliderConfig?.max??q.sliderMax, pct, fullTiming); break;
      case 'puzzle': case 'jumble':
        KAI_UI.showPuzzle(q.text, ai.order||[], q.puzzleItems||q.choices, pct, fullTiming); break;
    }
    KAI_UI.showEvidence(ai.rag);

    // Show consensus + confidence status
    const parts = [];
    if (ai._consensus === 'AGREE') parts.push('✓✓ Both APIs agree');
    else if (ai._consensus === 'RAG_RESOLVED') parts.push('📖✓ Study notes resolved disagreement');
    else if (ai._consensus === 'DISAGREE') parts.push('⚠️ APIs disagree');
    if (ai._ragMatch) parts.push('📖 RAG confirmed');
    if (parts.length) log(parts.join(' | '), 's');
  }

  async function maybeAutoAct(q, ai, pct) {
    const MIN_CONFIDENCE = 65; // Only auto-submit when confidence >= 65%

    if (pct < MIN_CONFIDENCE) {
      KAI_UI.setStatus(`🛑 Low confidence (${pct}%) — manual mode | Q:${sessionCount}`);
      log(`⏸️ Confidence ${pct}% < ${MIN_CONFIDENCE}% — skipping auto-submit`, 'w');
      return;
    }

    // Consensus disagreement: show but delay to give user override time
    if (ai._consensus === 'DISAGREE') {
      KAI_UI.setStatus(`⚠️ APIs disagree (${pct}%) — submitting in 2s | Q:${sessionCount}`);
      await sleep(2000);
    }

    await autoAct(q, ai);
  }

  async function autoAct(q, ai) {
    if (BLOCKED_PATHS.some(b => location.pathname.toLowerCase().includes(b))) return;
    const delay = settings.humanDelay ? (900 + Math.random()*1400) : (50 + Math.random()*100);
    await sleep(delay);

    await sendMsg({ type: 'CDP_START' });
    await sleep(150);

    try {
      switch(q.type) {
        case 'multiple_choice': case 'true_false': case 'quiz':
          await KahootEngine.clickChoices([ai.index]); break;
        case 'multi_select': case 'multiple_select_quiz':
          await KahootEngine.clickChoices(ai.indices || [ai.index]);
          await sleep(200);
          await KahootEngine.clickSubmit(); break;
        case 'type_answer': case 'open_ended':
          await KahootEngine.typeText(String(ai.answer||'')); break;
        case 'slider':
          await KahootEngine.setSlider(ai.numeric ?? parseFloat(ai.answer) ?? 0, q.sliderConfig); break;
        // puzzle/jumble: display only, no auto-click (too complex for drag)
      }
    } finally {
      await sendMsg({ type: 'CDP_END' });
    }
  }

  // ── DOM Detector (MutationObserver fallback) ─────────────────────────────
  const KahootDetector = {
    detect() {
      const text = this.findQuestionText();
      if (!text) return null;
      let type = 'unknown', choices = [], sliderMin = null, sliderMax = null, puzzleItems = [];
      const btns = findAnswerButtons();
      try {
        if (document.querySelector('[data-functional-selector="type-answer-input"],[class*="TypeAnswer" i],[class*="type-answer" i]')) {
          type = 'type_answer';
        } else if (document.querySelector('input[type="range"],[class*="SliderQuestion" i],[data-functional-selector*="slider" i],[class*="slider" i]')) {
          type = 'slider';
          const r = document.querySelector('input[type="range"],[data-functional-selector*="slider" i] input');
          if (r) { sliderMin=parseFloat(r.min)||0; sliderMax=parseFloat(r.max)||100; }
        } else if (document.querySelector('[data-functional-selector*="puzzle" i],[class*="OrderQuestion" i],[class*="puzzle" i],[class*="jumble" i],[data-functional-selector*="jumble" i]')) {
          type = 'puzzle';
          puzzleItems = [...document.querySelectorAll('[class*="orderItem" i],[class*="Puzzle" i] [class*="item" i],[data-functional-selector*="puzzle-item" i],[class*="jumble" i] [class*="item" i]')].map(e=>e.textContent.trim()).filter(Boolean);
          if (!puzzleItems.length && btns.length >= 2) { puzzleItems = btns.map(b => extractText(b)).filter(Boolean); }
        } else if (btns.length >= 2) {
          const sub = document.querySelector('[data-functional-selector="multi-select-submit-button"]');
          if (sub?.offsetParent) { type = 'multi_select'; }
          else {
            const tTexts = btns.map(b => extractText(b).toLowerCase());
            type = (btns.length===2 && (tTexts.includes('true')||tTexts.includes('false'))) ? 'true_false' : 'multiple_choice';
          }
          choices = btns.map(b => extractText(b)).filter(Boolean);
        }
      } catch(e) {}
      if (type === 'unknown') return null;
      return { text, type, choices, sliderMin, sliderMax, sliderConfig: { min: sliderMin, max: sliderMax, step: 1, unit: '' }, puzzleItems };
    },

    findQuestionText() {
      const SELS = [
        '[data-functional-selector="question-title"]',
        '[data-functional-selector*="question-title"]',
        '[class*="QuestionTitle" i]',
        '[class*="question-title" i]',
        '[class*="Title__title"]',
        '[class*="GameBlock"] h1',
        '[class*="GameBlock"] h2',
        '[data-functional-selector*="block-title" i]',
        '[class*="block-title" i]',
        'h1[class*="title" i]',
        'h2[class*="title" i]',
        'span[class*="title" i]',
        'h1', 'h2'
      ];
      const SKIP = ['kahoot!','kahoot','sign in','log in','nickname','ready','ready!','score','podium','rank','streak','loading','connecting','get ready','correct','incorrect','game over','time is up','times up'];
      for (const s of SELS) {
        try {
          for (const el of document.querySelectorAll(s)) {
            if (el.closest('#kai-hud')) continue;
            const t = el.textContent.trim();
            if (t.length >= 2 && t.length < 500 && /[a-zA-Z0-9]/.test(t)) {
              const tl = t.toLowerCase();
              if (!SKIP.some(w => tl === w || tl.startsWith(w + ' '))) return t;
            }
          }
        } catch(e) {}
      }
      return null;
    }
  };

  // ── Page Event Bridge (WebSocket path) ─────────────────────────────────────
  async function handlePageQuestion(detail) {
    const q = { ...(detail || {}) };
    if (!q.type || !q.title) return;
    q.text = q.title; // normalize field name
    log(`📡 WS: [${q.type}] "${q.title.slice(0,60)}"`, 's');
    await handleQuestion(q);
  }

  function dispatchPageEvent(name, detail) {
    const eid = detail && Number.isFinite(detail.__kaiEid) ? detail.__kaiEid : null;
    if (eid !== null) {
      const key = `${name}:${eid}`;
      if (seenPageEvents.has(key)) return;
      seenPageEvents.add(key);
      pageEventOrder.push(key);
      if (pageEventOrder.length > 300) {
        const stale = pageEventOrder.shift();
        if (stale) seenPageEvents.delete(stale);
      }
    }

    switch (name) {
      case 'kai:question':
        void handlePageQuestion(detail);
        break;
      case 'kai:reset':
        lastQuestionKey=''; isExecuting=false; KAI_UI.idle();
        break;
      case 'kai:gameOver':
        KAI_UI.setStatus(`Game Over | ${sessionCount} answered`); lastQuestionKey=''; isExecuting=false;
        break;
      case 'kai:getReady':
      case 'kai:timeUp':
        lastQuestionKey=''; isExecuting=false;
        break;
      case 'kai:nonScored':
        KAI_UI.setStatus(`Skipped: ${(detail||{}).type}`);
        break;
      case 'kai:revealAnswer': {
        const d = detail || {};
        if (!d.question || !d.correctAnswer) return;
        sendMsg({ action: 'STORE_ANSWER', question: d.question, answer: d.correctAnswer }).catch(()=>{});
        break;
      }
    }
  }

  window.addEventListener('message', e => {
    if (e.source !== window) return;
    const data = e.data || {};
    if (data.source !== 'KAI_PAGE_EVENT' || !data.name) return;
    dispatchPageEvent(data.name, data.detail);
  });

  window.addEventListener('kai:question', e => { dispatchPageEvent('kai:question', e.detail); });
  window.addEventListener('kai:reset',    e => { dispatchPageEvent('kai:reset', e.detail); });
  window.addEventListener('kai:gameOver', e => { dispatchPageEvent('kai:gameOver', e.detail); });
  window.addEventListener('kai:getReady', e => { dispatchPageEvent('kai:getReady', e.detail); });
  window.addEventListener('kai:timeUp',   e => { dispatchPageEvent('kai:timeUp', e.detail); });
  window.addEventListener('kai:nonScored', e => { dispatchPageEvent('kai:nonScored', e.detail); });
  window.addEventListener('kai:revealAnswer', e => { dispatchPageEvent('kai:revealAnswer', e.detail); });

  // ── MutationObserver (DOM fallback — catches questions WS might miss) ────
  const domObserver = new MutationObserver(debounce(() => {
    if (isExecuting) return;
    const q = KahootDetector.detect();
    if (!q) return;
    log(`👁️ DOM: [${q.type}] "${q.text.slice(0,60)}"`, 's');
    handleQuestion(q);
  }, 40));

  // ── Boot ─────────────────────────────────────────────────────────────────
  async function boot() {
    startDomObserver();

    settingsReady = loadSettings();
    await ensureUIReady();
    await settingsReady;
    KAI_UI.updateAutoPill();

    if (!hasAnyAIKey()) KAI_UI.error('Add API key in popup');
    else KAI_UI.idle();

    // Navigation + context recovery watchdog
    let lastUrl = location.href;
    setInterval(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        lastQuestionKey = '';
        isExecuting = false;
        if (BLOCKED_PATHS.some(b => location.pathname.toLowerCase().includes(b))) KAI_UI.idle();
      }
      if (!contextOK) {
        try { chrome.runtime.sendMessage({ type: 'PING' }, r => { if (r?.ok) { contextOK=true; loadSettings().then(()=>KAI_UI.updateAutoPill()); } }); } catch(e) {}
      }
    }, 1000);

    try {
      chrome.runtime.onMessage.addListener(msg => {
        if (msg.type === 'RELOAD_SETTINGS') settingsReady = loadSettings().then(() => { KAI_UI.updateAutoPill(); if (!hasAnyAIKey()) KAI_UI.error('Add API key'); });
      });
    } catch(e) { contextOK = false; }
  }

  boot();
})();
