# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Chrome Extension (Manifest V3) that adds semantic search to claude.ai using Voyage AI embeddings stored in IndexedDB. Users press Cmd+F / Ctrl+F on a Claude chat and get relevance-ranked results over their conversation history.

**Status:** Pre-implementation. The canonical design spec lives in [Outline/STRUCTURE.md](Outline/STRUCTURE.md) — every module, function signature, and architectural decision is documented there. No source code exists yet; `package.json`, `tsconfig.json`, and `manifest.json` still need to be created.

## Build Setup (when implemented)

- **Build tool:** esbuild
- **Language:** TypeScript (strict mode)
- **Package manager:** npm
- **Expected scripts:** `npm run build` (bundle), `npm run dev` (watch), `npm run lint` (tsc + eslint)
- **Output:** `dist/` — `content.js`, `background.js`, `options/`, `onboarding/`, `icons/`

To load the extension in Chrome: open `chrome://extensions`, enable Developer Mode, click "Load unpacked", select the `dist/` folder.

## Architecture

Three execution contexts communicate via `chrome.runtime.sendMessage`:

**Content script** (`src/content/`) — runs inside claude.ai tabs. `index.ts` bootstraps everything; `dom-reader.ts` extracts messages from the DOM (most fragile module — all claude.ai-specific selectors are confined here); `chat-observer.ts` watches for new messages via MutationObserver; `search-panel.ts` renders the UI; `result-jumper.ts` scrolls to clicked results.

**Background service worker** (`src/background/`) — handles all API calls, IndexedDB, and analytics. `message-router.ts` dispatches all incoming messages. `voyage-client.ts` wraps every Voyage AI call (embeddings, reranking, key validation). `embedding-queue.ts` implements visited-eager indexing: messages are batched and embedded only after the user opens a chat, never eagerly. `search-engine.ts` runs cosine similarity → threshold filter → dedup → rerank → enrich. `database.ts` wraps Dexie.js/IndexedDB.

**UI pages** — `src/options/` (settings, analytics dashboard, data controls) and `src/onboarding/` (first-run Voyage API key wizard). Both communicate with the service worker via the message router.

**Shared** (`src/shared/`) — `types.ts` (all interfaces and discriminated unions), `constants.ts` (all thresholds/limits/model names — tune values here, not inline), `errors.ts` (typed error classes), `timing.ts` (debounce/throttle), `logger.ts` (scrubs sensitive data before logging), `hash.ts` (content-change detection).

## Key Design Constraints

- **No `setInterval` in service worker** — MV3 workers are killed after ~30s idle. `embedding-queue.ts` and `query-cache.ts` use lazy eviction triggered by calls, not timers.
- **Search triggers on Enter only** — every search is a paid Voyage API call; live/debounced search is explicitly excluded from v1.
- **`dom-reader.ts` is the blast radius for claude.ai DOM changes** — all selectors are contained there so emergency patches are a single-file edit.
- **Shared modules have no upward imports** — `src/shared/` never imports from `src/content/` or `src/background/`.
- **Analytics are entirely local** — only Voyage AI receives query/embedding data; raw message text and queries are never stored in analytics events.
- **`validateApiKey` is the single source of truth** — both onboarding and options call `voyage-client.validateApiKey`; do not duplicate key validation logic.
