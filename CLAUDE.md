# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Chrome Extension (Manifest V3) that adds semantic search to claude.ai using Voyage AI embeddings stored in IndexedDB. Users press Cmd+F / Ctrl+F on a Claude chat and get relevance-ranked results over their conversation history. Privacy-focused: analytics are local-only; the only data that leaves the device goes to the Voyage API.

**Status:** Pre-implementation. The canonical design spec lives in [spec/STRUCTURE.md](spec/STRUCTURE.md) — every module, function signature, and architectural decision is documented there. Read it before writing code. No source code exists yet; `package.json`, `tsconfig.json`, and `manifest.json` still need to be created.

**STRUCTURE.md is the single source of truth** for the file/function inventory and type contracts. Build toward it; do not invent parallel architecture. If the implementation needs a file, function, or signature it doesn't anticipate, STOP and raise it — don't silently deviate. Editing STRUCTURE.md directly is allowed (developer-authorized, 2026-08-20), but never silently: name the precise change (what to add/rename/remove, with signature) and either ask first or flag it in the same reply. A spec edit the developer did not see is the failure mode this guards against.

## Scope (v1)

In-chat, current-chat semantic search only. Do NOT build v2/v3 features even when they look like helpful progress: no cross-chat search, no Cmd+K, no bulk import, no HyDE, no `voyage-4-large`, no local/in-browser inference, no encrypted key storage. No speculative hooks or partial implementations for later phases. Leaving clean architecture that accommodates the future (per STRUCTURE.md) is fine; building toward it is not.

## Build Setup (when implemented)

- **Build tool:** esbuild
- **Language:** TypeScript (strict mode + `noUncheckedIndexedAccess`)
- **Package manager:** npm
- **Lint/format:** Biome (single tool — do NOT add ESLint or Prettier)
- **Expected scripts:** `npm run build` (tsc --noEmit + esbuild bundle), `npm run dev` (watch), `npm run lint` (biome), `npm run eval` (golden-set test)
- **Output:** `dist/` — `content.js`, `background.js`, `options/`, `onboarding/`, `icons/`

To load the extension in Chrome: open `chrome://extensions`, enable Developer Mode, click "Load unpacked", select the `dist/` folder.

## Architecture

Three execution contexts communicate via `chrome.runtime.sendMessage`:

**Content script** (`src/content/`) — runs inside claude.ai tabs. `index.ts` bootstraps everything; `dom-reader.ts` extracts messages from the DOM (most fragile module — all claude.ai-specific selectors are confined here); `chat-observer.ts` watches for new messages via MutationObserver; `search-panel.ts` renders the UI; `result-jumper.ts` scrolls to clicked results.

**Background service worker** (`src/background/`) — handles all API calls, IndexedDB, and analytics. `message-router.ts` dispatches all incoming messages. `voyage-client.ts` wraps every Voyage AI call (embeddings, reranking, key validation). `embedding-queue.ts` implements visited-eager indexing: messages are batched and embedded only after the user opens a chat, never eagerly. `search-engine.ts` runs cosine similarity → threshold filter → dedup → rerank → enrich. `database.ts` wraps Dexie.js/IndexedDB.

**UI pages** — `src/options/` (settings, analytics dashboard, data controls) and `src/onboarding/` (first-run Voyage API key wizard). Both communicate with the service worker via the message router.

**Shared** (`src/shared/`) — `types.ts` (all interfaces and discriminated unions), `constants.ts` (all thresholds/limits/model names — tune values here, not inline), `errors.ts` (typed error classes), `timing.ts` (debounce/throttle), `logger.ts` (scrubs sensitive data before logging), `hash.ts` (content-change detection).

## Security (hard rules — see [docs/security.md](docs/security.md) for full reasoning)

- **Network: the only outbound destination is the Voyage API** (`VOYAGE_API_URL`). No `fetch`/`XMLHttpRequest`/`sendBeacon` to any other host, ever — no telemetry, error reporting, fonts, CDN. Enforced at runtime by manifest `host_permissions` (Voyage only); the code must match.
- **API key:** only ever in the Authorization header to Voyage. Never logged, never committed as a string literal, never in the build bundle. Stored in `chrome.storage.local` only — never `chrome.storage.sync` (it replicates to Google's servers).
- **Key is plaintext in `chrome.storage.local` by design — do NOT add encryption** (client-side key encryption is theater; see security.md).
- **Raw message text and raw query text:** never logged, never sent anywhere except the necessary Voyage embedding call. Queries reaching analytics are hashed first; raw query text is never persisted.
- **Analytics are entirely local.** v1 sends nothing off-device except the two Voyage exceptions above. Do NOT add a remote analytics endpoint, telemetry server, or usage beacon.
- **STOP and ask before editing** any code that reads/writes/transmits the API key or changes what analytics retains. Mark such code with a `// SECURITY:` comment.

## DOM Handling (claude.ai is not in training data)

- **NEVER invent, guess, or assume claude.ai's DOM structure or CSS selectors.** A guessed selector compiles, runs, and silently matches nothing — costing hours. When writing or fixing any code that reads the claude.ai DOM, STOP and ask the developer to paste the current HTML from DevTools on a live chat.
- All selectors stay confined to `dom-reader.ts`. Everything downstream consumes the clean `Message` objects it produces, never raw DOM.
- A correct selector is not enough: claude.ai is a streaming, virtualized React SPA. Reading mid-stream or before virtualization settles returns partial/stale data — handle via `isMessageStreaming`/`waitForStreamingToComplete`, not guard clauses.
- Saved claude.ai HTML may be used ONLY as a frozen fixture for pure parsing functions — never as the source of truth for live selectors.

## Voyage Integration (verified against docs — see [docs/voyage-integration.md](docs/voyage-integration.md) for detail)

- **Two model lines:** `voyage-4-lite` for embeddings, `rerank-2.5-lite` for reranking. Voyage rerankers are a separate model family — `voyage-4-lite` is not a valid reranker and must never be passed as the rerank `model`. Keep them as two constants (`VOYAGE_MODEL`, `VOYAGE_RERANK_MODEL`); never reuse one for both. Final — no swaps.
- **Dimension is a choice, not a fixed fact.** voyage-4-lite is Matryoshka: it supports 256/512/1024/2048 (1024 default). Pick one, pin it to a named `EMBEDDING_DIM` constant, and ensure storage + similarity math match it. The canary asserts `vector.length === EMBEDDING_DIM`, not a hardcoded 1024.
- **Voyage embeddings are normalized to length 1** → similarity is a plain dot product; do not re-normalize on the hot path. (A dev/eval-only norm check `|‖v‖−1| < 1e-3` is fine as a regression guard.)
- **Respect the `input_type` query/document asymmetry on every call** — never use one type for both.
- **Two-stage retrieval:** similarity → top 20 → rerank → top 10. Don't skip the rerank or rerank the full set.
- **Batch limits (hard API caps for voyage-4-lite):** ≤1,000 texts AND ≤1M tokens per request, whichever binds first. The batcher must cap on BOTH count and a cumulative-token estimate (reuse `estimateTokenCount`), flushing on whichever hits first. A 400 from an oversized batch is terminal-for-that-batch — split it, don't retry it unchanged.
- **Retry predicate:** retryable = 429, 5xx, network timeout (back off, capped attempts). Terminal = 400 (malformed/oversized), 401/403 (bad key — a security failure, not transient), other 4xx. Never an unbounded retry loop.
- **Free-tier rate limits:** 3 RPM AND 10K TPM. TPM binds first for indexing (~25 chunks/min at 400 tokens), so backoff must respect the per-minute token budget, not just request count.

## Error Handling (see [docs/error-conventions.md](docs/error-conventions.md) for detail)

- **Expected absence** (cache miss, no results) → return `T | null`; caller branches normally.
- **Genuine error that should abort** (Voyage down, malformed response, missing key) → throw, caught at ONE top-level boundary that renders a user-facing error. Search shows the error; no keyword fallback.
- **Never swallow errors.** No empty catch; never a catch that disguises a real error as expected absence.
- **Try/catch only at recovery boundaries** (search top level, indexing loop, message router) — not per-function. Between boundaries, throw and propagate.
- **Fire-and-forget async needs its own `.catch()`** — an un-awaited rejection bypasses every boundary and fails silently.
- **Never render a raw `error.message`/stack to the user**, and never log a raw error from a network/storage boundary (it may contain the key or message text — scrub it).

## TypeScript

- **Types in `shared/types.ts` are the canonical, developer-owned contract.** Conform to them. Never alter/add/rename/remove a type as a side effect of other work — if one genuinely needs to change, STOP and ask.
- **No `any`** — use `unknown` + narrowing. Do NOT annotate-the-shape: `const x: T = await res.json()` is a disguised hatch; parse to `unknown`, then validate.
- **No `!` non-null on boundary values** (DOM/network/storage) — narrow instead. (For `T | undefined` from indexing under `noUncheckedIndexedAccess`, narrow — don't `!`.)
  - **`noUncheckedIndexedAccess` — bounds handling.** The flag types every `arr[i]` as `T | undefined` (TS can't prove in-bounds). This is a BOUNDS check (does index N exist?), not a SHAPE guard — boundary validation never proved it, so narrowing it is not the banned core-guard duplication.
    1. Prefer not indexing: `for...of` and `.map` give a real `T` and don't trip the flag. (NOT array destructuring — `const [x] = arr` unsoundly types `x` as `T` even when empty; it bypasses the flag rather than handling it.)
    2. Need an index: `const x = items[0]; if (x === undefined) return;` then use `x`.
    3. `getAt` helper (throws on miss) only if #2 repeats 3x. No `!` (banned).
- **No `@ts-ignore`** — use `@ts-expect-error` + a comment if truly unavoidable.
- **Validate at trust boundaries, not in the core.** A value that crossed a boundary (network/raw storage/DOM/user input) is an unverified claim even if typed — validate it. A value passed between typed functions in the core is guaranteed — don't re-validate (that's slop). IndexedDB is a trust boundary: stored data can be stale or from an old schema, so check the data's validity (even though you trust Dexie's generic return type).

## Code Style (anti-slop)

Avoid:
- Over-commenting (inline comments narrating code that already reads as code). Any comment present must be accurate. Default to no inline comment — see **Comments** below for the function header, which is the exception and follows a different rule.
- Premature abstraction / over-engineering (no interfaces/factories/helper layers for single-use; no building for imagined scale).
- Verbose defensive code (no checks for conditions that can't happen; no validating already-typed core inputs — see boundary rule above). Exception: index-bounds narrowing under `noUncheckedIndexedAccess` is not slop — see the TypeScript rule.
- Leftover debug/dead code (no stray `console.log`, commented-out blocks, unreached paths).
- Vague names: nouns (`data`, `info`, `item`, `result`, `temp`), verbs (`handle`, `process`, `manage`), suffix crutches (`Manager`, `Helper`, `Wrapper`, generic `Service`/`Util`). Name what a thing *is*. Domain terms (`query`, `embedding`, `chunk`, `rerank`) and short loop locals (`i`, `e`) are fine.
- Catch-all modules (`utils.ts`/`helpers.ts`) and barrel files (`index.ts` re-exporting). Import the specific source file directly.

Before proposing code, run a self-critical pass: is this the simplest thing that solves the actual problem? Lean readable over clever — v1 scale is small (one chat, hundreds of chunks); the dominant cost is network, not local CPU. (But pick O(n) over O(n²) when both are equally clear.)

**Comments:** The comment above a function gives **what** it does and **why** it exists — never *how*. Soft cap ~3 lines; one line is usually too few. The test: could the developer implement the function from that comment alone, with no other context? That is what the comment is for — the developer writes all HAND code against AI-written typed shells, so the header is the spec, not decoration. Lead with the contract (input to output, what it returns), then the part of the why the finished code cannot show. Drop mechanics: no regex shapes, no loop structure, no data layout. *Exception — unreadable notation:* a one-line translation beside a regex, a bit mask, or dense index math is decoding, not restating (`/[ \t ]+/g` contains a literal invisible space). Those are wanted, not over-commenting.

**Comment pass on finished files (second pass):** The shell comment above was written for the developer to implement from, when no code existed yet. Once the developer finishes a file, go back through and cut those headers down for a seasoned reader who has the finished body in front of them. This pass *reverses* the shell calibration: there, one line is usually too few; here, one line is usually the whole answer.

- **NEVER touch a comment the developer wrote themselves.** Theirs are the ones *inside* a function body — trailing a line of code, or on their own line between statements. Yours are only the header block directly above a function. The header is the sole thing this pass may rewrite; everything between the braces is off-limits, in this pass and every other.
- **A header the developer deleted stays deleted.** Removing the shell’s header is a decision, not an oversight — that function carries no header, and this pass never writes one back.
- **One sentence, saying what the function does.** That is the whole header. The why, the ordering, the trust-boundary and worker-lifecycle notes all belonged to the shell — the finished code shows them now. A second sentence is rare and has to earn itself: reserve it for a line that would otherwise read as redundant or wrong (`query-cache.get`'s `cache.delete` before `cache.set`; `analytics.persist`'s `await hydrate()`). Restating a project-wide convention once per function is the most common way this rule gets broken.
- **Lean hard toward deleting the header outright.** Short, self-describing functions — one-line wrappers, trivial getters, single-expression predicates like `isExpired` — need nothing at all. On a close call, delete. Then say why in the reply, per function, so the developer can put one back.
- `// SECURITY:` and `// ASSUMPTION:` blocks are not descriptive headers. They are never cut or softened.

This pass is comments only: no code changes, no renames.

**Duplication:** Check before creating — if a concern already has a home, use or extend it; never fork a parallel `…V2`. (If extending would break other callers, STOP and ask.) Separately, for *incidental* look-alike code in distinct concerns, use rule-of-three: don't extract a shared helper until the same logic appears a third time. Single-home modules (`shared/hash.ts`, `shared/timing.ts`) are canonical — duplicating their logic even once is a regression.

## Generated Shells (two hard rules)

When generating a module shell, both of these are required. They are the two most important rules for shell generation and the two most often missed:

1. **Functions go in build order — callees before callers, leaves first.** Build the call graph *before* writing the shell. Never use STRUCTURE.md's key-functions/minor-functions split as the file order; that is a documentation grouping, not a build order. The developer implements top-down, so the first function in the file is the first one written by hand — if it sits at the top of the call graph, every one of its tests throws inside an unimplemented stub and there is no green signal until the whole module is done.
2. **A bare `// commit` line at every commit boundary** — on its own line, blank line above and below, between function blocks. This is the pre-planned commit sequence; without it the developer has to re-derive it mid-implementation. **A marker brackets a testable increment, NOT a function.** Ask what the smallest group of functions is that lands with something green, and put the boundary there. Functions that cannot be verified apart ship together: a helper with its only caller, a family of predicates, a writer with the reader that proves it. Markers are always fewer than functions — a shell with one per function is wrong.

Precedent, and the range is wide: `text-cleaner.ts` had 6 functions and 0 markers (the whole module is one increment); `chunker.ts` 11 and 4; `settings.ts` 8 and 4; `database.ts` 11 and 6 (`defineSchema` + `init` land together, as do `clearAll` + `getStorageStats` + `estimateRecordSize`); `voyage-client.ts` 16 and 6 (three payload builders in one, five error predicates in another). `similarity.ts` shipped in build order as `dotProduct` → `cosineSimilarity` → `magnitude` → `normalizeVector`. The `query-cache.ts` shell (`939047c`) shipped with neither rule applied and cost four days on `get`, whose first statement calls `evictExpired`; order corrected in `a9029fc`.

## Workflow

- **Small, reviewable diffs — one concern at a time.** This is what makes every other rule checkable. (A cross-file change like adding a field to a shared type is still one concern.)
- **No drive-by fixes.** Modify only what the task requires. If you spot something else wrong, surface it as a candidate task — don't fix it in passing (it widens the diff, may misread intent, and makes commits dishonest). Surface security findings prominently, not as a quiet note.
- **No new files without justification.** In STRUCTURE.md → fine. Genuinely new module → STOP and ask, naming the concern. (Test fixtures and a test file beside its module ride along.)
- **Uncertainty:** stop-and-ask when a wrong guess fails silently/expensively (selectors, Voyage contract shapes, the fixed type contract). Mark-and-continue (with a `// ASSUMPTION:` comment + a note in the summary) when it fails loudly/cheaply (internal type guesses).
- **Signatures in STRUCTURE.md are firm by default.** A wrong one is corrected by stop-and-ask before changing it, not self-service refinement. No parameter without a current caller that needs it.
- **Verify before "done":** `npm run build` (tsc --noEmit green + esbuild clean) must pass. Build-passing proves it compiles/assembles, not that logic is correct — that lives in the golden set / tests.
- **Commits:** Conventional Commits style (`feat`, `fix`, `refactor`, `docs`, `test`, `chore`) + optional scope, e.g. `feat(search-panel): add result rendering`. One logical change per commit; accurate type.

## Authorship Split (HAND / GEN)

The developer writes TypeScript only — no HTML or CSS. Mirrors the dry-run discipline: HAND = developer-written; GEN = AI-generated and only skimmed. GEN and HAND meet exclusively through typed function signatures: GEN render code receives data and emits events, never makes API/storage calls directly; HAND logic never reaches into GEN-built DOM. `textContent` only in GEN render code — no `innerHTML`.

**GEN files (AI-owned outright):**
`src/background/analytics.ts` · `src/options/options.html` · `src/options/options.module.css` · `src/onboarding/onboarding.html` · `src/onboarding/onboarding.module.css` · `src/content/search-panel.module.css` · `src/content/panel.module.css` · `src/css-modules.d.ts` (CSS-module import plumbing)

**GEN functions inside mixed files** (markup-coupled construction and rendering; each file's remaining functions are HAND):
- `search-panel.ts` — `createPanel`, `destroyPanel`, `showPanel`, `hidePanel`, `buildResultCard`, `renderResults`, `renderEmptyState`, `renderErrorState`, `renderLoadingState`, `renderIndexingProgress`, `updateSearchInput`, `focusSearchInput`, `highlightSelectedResult`, `formatTimestamp`, `truncateText`
- `options.ts` — `loadCurrentSettings`, `renderAnalyticsDashboard`, `showStorageUsage`, `handleFormSubmit`, `showConfirmationDialog`, `showSuccessToast`, `showErrorToast`, `formatBytes`, `bindEventListeners`
- `onboarding.ts` — `goToStep`, `updateProgressIndicator`, `showStepError`, `bindStepEventListeners`, `openVoyageSignup`, `copyToClipboard`

**`background/settings.ts` is GEN (developer-authorized, 2026-08-17):** thin `chrome.storage.local` wrappers with no domain logic — it exercises Chrome extension plumbing, not the embedding/search core the developer is building to learn. Its tests stay HAND and pin the contract. Nothing in Security relaxes: the module is still the only door to the API key, `chrome.storage.sync` is still banned, and the `// SECURITY:` markers on `getApiKey`, `setApiKey`, and `clearAllSettings` still mean STOP and ask before editing them. Its callers stay HAND — `saveApiKey`, `resetEverything`, and `validateAndSaveKey` decide *when* the key is written and erased.

**HAND (everything else):** all of `shared/` and `background/` except `settings.ts` and `analytics.ts`, `content/index.ts`, `keystroke-interceptor.ts`, `chat-observer.ts`, `result-jumper.ts`, all tests, and the paid-API and destructive paths inside mixed files — `handleResultClick`, `handleKeyboardNavigation`, `saveApiKey`, `clearIndex`, `resetEverything`, `validateAndSaveKey`, `markOnboardingComplete`.

**`dom-reader.ts` is GEN from pasted HTML:** AI writes it, but only against live claude.ai HTML the developer pastes from DevTools. The DOM rule above is unchanged — never from guessed selectors.

**Workflow relaxation for GEN code** (developer-authorized, 2026-08-12): inside GEN files and GEN functions, whole-file diffs and non-exported helpers need no stop-and-ask, and the no-new-files rule does not apply to the GEN file list above. Everything else holds everywhere, GEN included: the Security rules, the network rule, the DOM-selector rule, `shared/types.ts` contracts, and exported signatures in STRUCTURE.md.

**Content-script CSS route (decided):** components import their CSS modules (`import styles from "./search-panel.module.css"`); esbuild bundles all content-side CSS into `dist/content.css` beside `content.js`. When the first such import lands, add `"css": ["content.css"]` to the manifest's content_scripts entry — not before, since a listed-but-missing CSS file stops the extension from loading. The options/onboarding shells link their emitted `options.css` / `onboarding.css`.

## Testing

- v1: light tests on pure-logic functions only (`chunkMessage`, `estimateTokenCount`, `cosineSimilarity`, `dotProduct`, threshold logic). Framework: Vitest. Scaffold the test file and write happy-path cases; surface the edge cases you're leaving for the developer to write (don't omit them silently). No DOM/network/integration tests in v1.
- Golden set: standalone `npm run eval`, separate from Vitest. Runs query/answer pairs through the real Voyage pipeline (no mocks), outputs MRR + per-query hits/misses. Run deliberately during tuning — costs real API calls.

## Key Design Constraints

- **No `setInterval` in service worker** — MV3 workers are killed after ~30s idle. `embedding-queue.ts` and `query-cache.ts` use lazy eviction triggered by calls, not timers.
- **Search triggers on Enter only** — every search is a paid Voyage API call; live/debounced search is explicitly excluded from v1.
- **`dom-reader.ts` is the blast radius for claude.ai DOM changes** — all selectors are contained there so emergency patches are a single-file edit.
- **Shared modules have no upward imports** — `src/shared/` never imports from `src/content/` or `src/background/`.
- **Analytics are entirely local** — only Voyage AI receives query/embedding data; raw message text and queries are never stored in analytics events.
- **`validateApiKey` is the single source of truth** — both onboarding and options call `voyage-client.validateApiKey`; do not duplicate key validation logic.
