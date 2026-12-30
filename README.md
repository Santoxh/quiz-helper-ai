# Kahoot Elite AI

A Chrome extension that reads the current Kahoot question, looks it up in your own study notes, and shows a suggested answer with the notes it came from.

Use it for practice and self-study, or where the host has agreed to it. Using it in a graded or competitive quiz without permission is cheating and may break Kahoot's terms.

## How the RAG pipeline works

1. **Load**: notes pasted in the popup, `.txt` / `.md` / `.csv` files, and answers learned from earlier quizzes.
2. **Chunk**: Q&A pairs stay whole; longer text is split by section into overlapping windows.
3. **Retrieve**: BM25 keyword search always runs. With a HuggingFace token and a built index, embedding search runs too.
4. **Fuse**: the two rankings are merged with reciprocal rank fusion, and weak matches are dropped.
5. **Generate**: the best chunks go to the model as evidence. With both OpenRouter and Groq keys, the two answers are compared.
6. **Show evidence**: the overlay lists the matching notes and a confidence score.

If HuggingFace is unavailable, the extension falls back to keyword search.

## Install

1. Download or clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select this folder.

## Set up

1. Open the extension popup and add an [OpenRouter](https://openrouter.ai/keys) key, a [Groq](https://console.groq.com/keys) key, or both.
2. Paste notes or choose study files, then click **Save Configuration**.
3. Optional: add a [HuggingFace token](https://huggingface.co/settings/tokens) and click **Build Study Index**. Rebuild it when your notes change.

Auto-submit is off by default.

`notes-generator.html` is a standalone page that turns a transcript into notes suited to retrieval. Open it directly in a browser.

## Privacy

Keys and notes are stored unencrypted in the browser's local extension storage. Questions and matching notes are sent to OpenRouter and/or Groq. Building the index sends your notes to HuggingFace.

## Tests

Requires Node.js 20 or later; there is nothing to install.

```
node --test
```

## Files

| File | Purpose |
| --- | --- |
| `rag.js` | Notes parsing, chunking, BM25, rank fusion |
| `background.js` | Retrieval, model calls, answer checking |
| `content.js`, `overlay.css` | Question detection and overlay |
| `injected.js` | Reads quiz events in the page |
| `popup.html`, `popup.js` | Settings, study files, index building |
