// ═══════════════════════════════════════════════════════════════════════════════
// injected.js v7 — Runs in the PAGE context (MAIN world).
// Hooks WebSocket to intercept Kahoot questions and submit answers via WS.
// ═══════════════════════════════════════════════════════════════════════════════
(function () {
  'use strict';

  const TAG = '[KElite]';
  const log = (...a) => console.log(`%c${TAG}`, 'color:#38bdf8;font-weight:bold', ...a);
  const warn = (...a) => console.warn(`%c${TAG}`, 'color:#fbbf24;font-weight:bold', ...a);

  const OrigWebSocket = window.WebSocket;

  // ── Shared game state ──────────────────────────────────────────────────────
  window.__kaiWS        = null;
  window.__kaiClientId  = null;
  window.__kaiGameId    = null;
  window.__kaiQIdx      = 0;
  window.__kaiMsgId     = 0;
  window.__kaiTimedOut   = false;   // v7: track TIME_UP to prevent late submits
  window.__kaiLastQuestion = null;
  window.__kaiEvtSeq = 0;

  // Kahoot WS message IDs → human-readable event names (from kbot klib.py)
  const MSG_CODES = {
    1:'GET_READY', 2:'START_QUESTION', 3:'GAME_OVER', 4:'TIME_UP',
    8:'REVEAL_ANSWER', 9:'START_QUIZ', 10:'RESET_CONTROLLER',
    13:'REVEAL_RANKING', 14:'USERNAME_ACCEPTED', 15:'USERNAME_REJECTED',
    45:'GAME_BLOCK_ANSWER', 50:'SUBMIT_TWO_FACTOR',
    52:'TWO_FACTOR_AUTH_CORRECT', 53:'RESET_TWO_FACTOR_AUTH'
  };

  // Question types we can answer
  const ANSWERABLE = new Set([
    'quiz', 'multiple_choice', 'true_false',
    'multiple_select_quiz', 'multi_select',
    'pin_it', 'jumble', 'puzzle', 'slider',
    'open_ended', 'type_answer'
  ]);

  // Non-scored question types we should skip silently
  const SKIP_TYPES = new Set(['survey', 'word_cloud', 'poll', 'brainstorm']);

  // ── HTML entity decoder (v7: handles double-encoded) ──────────────────────
  const _dec = document.createElement('textarea');
  function decode(str) {
    if (typeof str !== 'string') return String(str ?? '');
    let result = str;
    // Loop to handle double-encoded entities like &amp;amp;
    for (let i = 0; i < 3; i++) {
      _dec.innerHTML = result;
      const decoded = _dec.value;
      if (decoded === result) break;
      result = decoded;
    }
    return result.replace(/<[^>]*>/g, '');
  }

  function normalizeQuestionType(type) {
    const t = String(type || '').trim().toLowerCase();
    const aliases = {
      multiple_select: 'multiple_select_quiz',
      multi_select_quiz: 'multiple_select_quiz',
      open_ended_text: 'open_ended',
      openended: 'open_ended',
      typeanswer: 'type_answer'
    };
    return aliases[t] || t;
  }

  function extractChoiceText(choice, index) {
    if (typeof choice === 'string') return decode(choice);
    const text = choice?.answer || choice?.text || choice?.label || '';
    if (typeof text === 'string' && text.trim()) return decode(text);
    const alt = choice?.imageMetadata?.altText || choice?.alt || choice?.description || '';
    if (alt) return decode(alt);
    const hasImage = !!(choice?.image || choice?.imageUrl || choice?.media?.image);
    return hasImage ? `Image ${index + 1}` : '';
  }

  function resolveCorrectAnswer(correctChoices, lastQuestion) {
    if (!lastQuestion?.choices?.length) return '';
    if (typeof correctChoices === 'string') return decode(correctChoices);
    const raw = Array.isArray(correctChoices) ? correctChoices : [correctChoices];
    const answers = [];

    if (raw.every(v => typeof v === 'boolean')) {
      raw.forEach((picked, i) => { if (picked && lastQuestion.choices[i]) answers.push(lastQuestion.choices[i]); });
    } else if (raw.every(v => typeof v === 'number')) {
      raw.forEach(i => { if (lastQuestion.choices[i] != null) answers.push(lastQuestion.choices[i]); });
    } else {
      raw.forEach(item => {
        if (typeof item === 'string') answers.push(decode(item));
        else if (typeof item?.choice === 'number' && lastQuestion.choices[item.choice] != null) answers.push(lastQuestion.choices[item.choice]);
        else if (typeof item?.index === 'number' && lastQuestion.choices[item.index] != null) answers.push(lastQuestion.choices[item.index]);
        else {
          const text = item?.answer || item?.text || item?.label || '';
          if (text) answers.push(decode(text));
        }
      });
    }

    return answers.filter(Boolean).join(' | ');
  }

  // ── WebSocket wrapper ──────────────────────────────────────────────────────
  window.WebSocket = function (url, protocols) {
    const ws = protocols ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);

    // Only hook Kahoot sockets
    const urlStr = url instanceof URL ? url.href : String(url);
    const isKahoot = urlStr.includes('kahoot.it');
    if (isKahoot) {
      window.__kaiWS = ws;
      log('WS hooked:', urlStr.slice(0, 80));
    }

    ws.addEventListener('open', () => {
      if (isKahoot) log('WS connected:', urlStr.slice(0, 80));
    });

    ws.addEventListener('message', function (event) {
      if (!isKahoot) return; // v7: only parse Kahoot traffic
      try {
        if (typeof event.data !== 'string') return;
        const parsed = JSON.parse(event.data);
        const items = Array.isArray(parsed) ? parsed : [parsed];

        for (const item of items) {
          // Track client ID
          if (item.clientId && !window.__kaiClientId) {
            window.__kaiClientId = item.clientId;
          }

          // Track message ID sequence
          if (item.id) {
            const mid = parseInt(item.id, 10);
            if (!isNaN(mid) && mid > window.__kaiMsgId) window.__kaiMsgId = mid;
          }

          // Track game ID
          if (item.data?.gameid && window.__kaiGameId !== item.data.gameid) {
            window.__kaiGameId = item.data.gameid;
            window.__kaiQIdx = 0;
            window.__kaiTimedOut = false;
            log('Game joined:', window.__kaiGameId);
          }

          // Parse content payload
          if (item.data?.content) {
            let content;
            try {
              content = typeof item.data.content === 'string'
                ? JSON.parse(item.data.content)
                : item.data.content;
            } catch { continue; } // v7: skip unparseable content silently

            // Detect event type by message 'id' field
            const msgId = item.data?.id;
            const kind = MSG_CODES[msgId] || '';

            // v7: GET_READY → pre-warm the pipeline
            if (kind === 'GET_READY') {
              window.__kaiTimedOut = false; // reset for new question
              fire('kai:getReady', { questionIndex: content.questionIndex ?? window.__kaiQIdx });
            }

            // v7: TIME_UP → block late submissions
            if (kind === 'TIME_UP') {
              window.__kaiTimedOut = true;
              log('TIME_UP — blocking further submissions');
              fire('kai:timeUp', {});
            }

            // v7: RESET_CONTROLLER → full state reset
            if (kind === 'RESET_CONTROLLER') {
              log('Controller reset');
              resetState();
              fire('kai:reset', {});
              continue;
            }

            // START_QUIZ carries the quiz title + answer count array
            if (kind === 'START_QUIZ' || content.quizQuestionAnswers) {
              const title = content.quizName || content.title || '';
              const questionCounts = content.quizQuestionAnswers || [];
              log('Quiz started:', title, `(${questionCounts.length} questions)`);
              fire('kai:gameStart', { title, questionCounts, gameId: window.__kaiGameId });
            }

            // START_QUESTION or question content with a type
            if (content.type && (content.title != null || content.question != null)) {
              const qType = normalizeQuestionType(content.type);
              if (SKIP_TYPES.has(qType)) {
                fire('kai:nonScored', { type: qType });
                continue;
              }
              if (!ANSWERABLE.has(qType)) continue;

              window.__kaiTimedOut = false; // v7: new question resets timeout flag

              const questionIndex = content.questionIndex ?? window.__kaiQIdx;
              window.__kaiQIdx = questionIndex;

              // Build choices array with proper decoding
              let choices = [];
              if (content.choices && qType !== 'pin_it' && qType !== 'slider' && qType !== 'open_ended' && qType !== 'type_answer') {
                choices = content.choices.map((c, i) => extractChoiceText(c, i));
              }

              let puzzleItems = [];
              if (qType === 'puzzle' || qType === 'jumble') {
                const sourceItems = Array.isArray(content.items) ? content.items : Array.isArray(content.blocks) ? content.blocks : content.choices;
                puzzleItems = Array.isArray(sourceItems) ? sourceItems.map((item, i) => extractChoiceText(item, i)).filter(Boolean) : [];
                if (!choices.length) choices = puzzleItems.slice();
              }

              // v7.1: True/False often arrives with empty choices — inject defaults
              if (qType === 'true_false' && choices.length === 0) {
                choices = ['True', 'False'];
              }

              // Slider config
              let sliderConfig = null;
              if (qType === 'slider') {
                const r = content.range || content.slider || {};
                sliderConfig = {
                  min: r.min ?? content.min ?? 0,
                  max: r.max ?? content.max ?? 100,
                  step: r.step ?? content.step ?? 1,
                  unit: r.unit ?? content.unit ?? ''
                };
              }

              // v7: Extract actual number of correct answers for multi-select hint
              let numCorrect = null;
              if (content.numberOfChoices) numCorrect = content.numberOfChoices;

              const q = {
                type: qType,
                title: decode(content.title || content.question || ''),
                choices,
                questionIndex,
                imageUrl: content.image || content.media?.image || content.media?.url || null,
                sliderConfig,
                puzzleItems,
                numCorrect,
                timeLeft: content.timeAvailable || content.timeLeft || null
              };

              window.__kaiLastQuestion = q;
              log(`Q${questionIndex}: [${q.type}] "${q.title.slice(0, 80)}" | ${q.choices.length} choices`);
              fire('kai:question', q);
            }

            // GAME_OVER
            if (kind === 'GAME_OVER') {
              log('Game over');
              fire('kai:gameOver', {});
            }

            // REVEAL_ANSWER → useful for logging
            if (kind === 'REVEAL_ANSWER') {
              const correctChoices = content.correctChoices || content.correct || [];
              fire('kai:revealAnswer', {
                correctChoices,
                correctAnswer: resolveCorrectAnswer(correctChoices, window.__kaiLastQuestion),
                question: window.__kaiLastQuestion?.title || '',
                questionIndex: content.questionIndex ?? window.__kaiQIdx
              });
            }
          }
        }
      } catch (e) { /* WS parse noise — ignore */ }
    });

    ws.addEventListener('close', () => {
      if (isKahoot) {
        log('WS closed');
        resetState();
        fire('kai:reset', {});
      }
    });

    // Preserve original send
    const origSend = ws.send.bind(ws);
    ws.send = function (data) { return origSend(data); };

    return ws;
  };

  // Preserve prototype chain so `instanceof WebSocket` still works
  window.WebSocket.prototype = OrigWebSocket.prototype;
  Object.defineProperties(window.WebSocket, {
    CONNECTING: { value: 0 }, OPEN: { value: 1 },
    CLOSING: { value: 2 }, CLOSED: { value: 3 }
  });

  function resetState() {
    window.__kaiWS = null;
    window.__kaiClientId = null;
    window.__kaiGameId = null;
    window.__kaiQIdx = 0;
    window.__kaiMsgId = 0;
    window.__kaiTimedOut = false;
    window.__kaiLastQuestion = null;
    window.__kaiEvtSeq = 0;
  }

  // ── Send answer via WebSocket ──────────────────────────────────────────────
  function wsSend(contentObj) {
    const ws = window.__kaiWS;
    if (!ws || ws.readyState !== OrigWebSocket.OPEN || !window.__kaiGameId || !window.__kaiClientId) {
      warn('Cannot send — WS not ready');
      return false;
    }
    if (window.__kaiTimedOut) {
      warn('Cannot send — TIME_UP already received');
      return false;
    }
    window.__kaiMsgId++;
    ws.send(JSON.stringify([{
      id: String(window.__kaiMsgId),
      channel: '/service/controller',
      clientId: window.__kaiClientId,
      data: {
        gameid: window.__kaiGameId,
        type: 'message',
        host: 'kahoot.it',
        id: 45,
        content: JSON.stringify(contentObj)
      },
      ext: {}
    }]));
    log('WS OUT:', contentObj.type, JSON.stringify(contentObj).slice(0, 120));
    return true;
  }

  // ── Answer execution via postMessage (v7.2: fixes cross-world isolation) ────
  // content.js (ISOLATED) sends via postMessage instead of CustomEvent
  // because CustomEvent.detail gets stripped crossing world boundaries
  window.addEventListener('message', e => {
    if (!e.data || e.data.source !== 'KAI_SUBMIT') return;

    const d = e.data;
    const qi = window.__kaiQIdx;
    let success = false;

    log('Submit received via postMessage:', d.type, 'index:', d.index);

    switch (d.type) {
      case 'quiz':
      case 'true_false':
      case 'multiple_choice':
        success = wsSend({ type: 'quiz', choice: d.index, questionIndex: qi });
        break;

      case 'multiple_select_quiz':
      case 'multi_select':
        success = wsSend({ type: 'multiple_select_quiz', choice: d.indices || [d.index], questionIndex: qi });
        break;

      case 'slider':
        success = wsSend({ type: 'slider', choice: d.numeric, questionIndex: qi });
        break;

      case 'pin_it':
        success = wsSend({ type: 'pin_it', pinX: d.x / 100, pinY: d.y / 100, questionIndex: qi });
        break;

      case 'open_ended':
      case 'type_answer':
        success = wsSend({ type: 'open_ended', choice: String(d.answer || ''), questionIndex: qi });
        break;

      case 'jumble':
        success = wsSend({ type: 'jumble', choice: d.order, questionIndex: qi });
        break;

      default:
        warn('Unknown submission type:', d.type);
    }

    // Report result back via postMessage
    window.postMessage({ source: 'KAI_SUBMIT_RESULT', success, type: d.type }, '*');
  });

  // ── Submit button finder (for DOM-based fallback submission) ────────────────
  function findSubmitButton() {
    const selectors = [
      '[data-functional-selector="submit-button"]',
      '[data-functional-selector="multi-select-submit-button"]',
      '[data-functional-selector="multi-select-submit"]',
      '[data-functional-selector="jumble-submit-button"]',
      '[data-functional-selector="slider-submit"]',
      '[data-functional-selector="text-answer-submit"]',
      '[data-functional-selector="pin-answer-submit"]',
      '[data-functional-selector="confirm"]',
      '[data-functional-selector*="submit"]',
      'button[type="submit"]'
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && !btn.disabled && btn.offsetParent !== null) return btn;
    }
    for (const btn of document.querySelectorAll('button')) {
      const t = btn.textContent.trim().toLowerCase();
      if (['submit', 'confirm', 'done', 'check'].includes(t) && !btn.disabled && btn.offsetParent !== null) return btn;
    }
    return null;
  }

  // ── DOM-based MCQ click fallback ───────────────────────────────────────────
  window.addEventListener('kai:clickChoiceDOM', e => {
    const { index } = e.detail;
    // Look for standard data attributes or generic buttons as a fallback
    let btns = Array.from(document.querySelectorAll('[data-functional-selector^="answer-"]'));
    if (btns.length === 0) btns = Array.from(document.querySelectorAll('button[role="button"]:not([type="submit"])'));
    if (btns.length === 0) btns = Array.from(document.querySelectorAll('button'));
    
    if (btns[index]) {
      btns[index].click();
      log('DOM fallback: clicked choice', index);
      setTimeout(() => { const btn = findSubmitButton(); if (btn) btn.click(); }, 400);
    }
  });

  // ── DOM-based multi-select click fallback ──────────────────────────────────
  window.addEventListener('kai:clickMultiDOM', e => {
    const { indices } = e.detail;
    let btns = Array.from(document.querySelectorAll('[data-functional-selector^="answer-"]'));
    if (btns.length === 0) btns = Array.from(document.querySelectorAll('button[role="button"]:not([type="submit"])'));
    if (btns.length === 0) btns = Array.from(document.querySelectorAll('button'));
    
    for (const idx of (indices || [])) {
      if (btns[idx]) btns[idx].click();
    }
    setTimeout(() => { const btn = findSubmitButton(); if (btn) btn.click(); }, 500);
  });

  // ── DOM-based slider setter — React-compatible multi-strategy ──────────────
  window.addEventListener('kai:setSliderDOM', e => {
    const { value } = e.detail;

    // Find the slider input — try all known Kahoot selectors
    const input = document.querySelector('input[data-functional-selector="slider-scale"]')
      || document.querySelector('[data-functional-selector*="slider"] input')
      || document.querySelector('[class*="SliderQuestion"] input')
      || document.querySelector('[class*="slider" i] input[type="range"]')
      || document.querySelector('input[type="range"]');

    if (!input) {
      warn('Slider input not found in DOM');
      return;
    }

    const min   = parseFloat(input.min)  || 0;
    const max   = parseFloat(input.max)  || 100;
    const step  = parseFloat(input.step) || 1;

    // Snap value to nearest valid step and clamp to range
    let clamped = Math.max(min, Math.min(max, value));
    let snapped = Math.round((clamped - min) / step) * step + min;
    // Fix floating point (e.g. 0.1 + 0.2 = 0.30000000000000004)
    snapped = parseFloat(snapped.toFixed(10));
    // Final clamp after snap
    snapped = Math.max(min, Math.min(max, snapped));

    log(`Slider: setting value ${snapped} (raw: ${value}, range: ${min}-${max}, step: ${step})`);

    // STRATEGY 1: React fiber nativeInputValueSetter (most reliable for React-controlled inputs)
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (nativeSetter) {
      nativeSetter.call(input, snapped);
    } else {
      input.value = snapped;
    }

    // Fire all events React listens to — order matters
    input.dispatchEvent(new Event('focus',  { bubbles: true }));
    input.dispatchEvent(new InputEvent('input',  { bubbles: true, data: String(snapped) }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

    // STRATEGY 2: Also try setting via React internal fiber (handles some edge cases)
    try {
      const fiberKey = Object.keys(input).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
      if (fiberKey) {
        let fiber = input[fiberKey];
        // Walk up to find onChange handler
        while (fiber) {
          const props = fiber.memoizedProps || fiber.pendingProps;
          if (props && typeof props.onChange === 'function') {
            props.onChange({ target: input, currentTarget: input, type: 'change',
              nativeEvent: new Event('change'), preventDefault: ()=>{}, stopPropagation: ()=>{} });
            log('Slider: triggered React onChange via fiber');
            break;
          }
          fiber = fiber.return;
        }
      }
    } catch(err) { warn('Slider fiber strategy failed:', err.message); }

    // Submit after React has processed the change
    setTimeout(() => {
      const btn = findSubmitButton();
      if (btn) { btn.click(); log('Slider: submit clicked'); }
      else { warn('Slider: submit button not found after setting value'); }
    }, 500);
  });

  // ── DOM-based open-ended typing (backup) ───────────────────────────────────
  window.addEventListener('kai:typeAnswerDOM', async e => {
    const { answer } = e.detail;
    const input = document.querySelector('input[data-functional-selector="text-answer-input"]')
      || document.querySelector('input[type="text"]');
    if (!input) return;
    input.focus();
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    const maxLen = parseInt(input.getAttribute('maxlength'), 10) || 20;
    const trimmed = String(answer || '').slice(0, maxLen);
    // Instant paste for speed
    if (nativeSetter) nativeSetter.call(input, trimmed);
    else input.value = trimmed;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: trimmed, inputType: 'insertText' }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    setTimeout(() => { const btn = findSubmitButton(); if (btn) btn.click(); }, 400);
  });

  // ── Utility ────────────────────────────────────────────────────────────────
  function fire(name, detail) {
    const payload = { ...(detail ?? {}), __kaiEid: ++window.__kaiEvtSeq };
    window.postMessage({ source: 'KAI_PAGE_EVENT', name, detail: payload }, '*');
    window.dispatchEvent(new CustomEvent(name, { detail: payload }));
  }

  log('Injected v7 — listening for Kahoot WS');
})();
