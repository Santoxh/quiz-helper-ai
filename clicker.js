// clicker.js v3.0 — Fallback layer if CDP is inaccessible
(function() {
  'use strict';
  window.addEventListener('message', e => {
    if (!e.data || e.data.source !== 'KAI_CONTENT') return;
  });
  // Since CDP is heavily reliable, clicker.js exists just to satisfy manifest constraints if needed.
  // The actual heavy lifting is done in content.js > KahootEngine via CDP messages to background.js
})();
