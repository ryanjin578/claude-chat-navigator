# Chat Navigator — Extension Structure

> Source of truth for the file and function inventory. Update this file as the extension evolves.
> To regenerate the interactive tree map, paste this file back to Claude and say "regenerate the tree map."

---

## Content Script — `src/content/`
Runs inside claude.ai tabs. Reads the DOM, intercepts keystrokes, and renders the search panel UI.

---

### `index.ts`
Entry point. Bootstraps the extension on page load and handles SPA navigation between chats.

**Key functions**
- `bootstrap(): void` — wires up all listeners and registers message handlers on initial script injection
- `handleUrlChange(url: string): void` — re-initialises per-chat state when the user navigates between chats
- `registerMessageHandlers(): void` — sets up routing for messages to and from the background script
- `handleVisibilityChange(): void` — pauses observers when the tab is hidden to save resources
- `indexCurrentChat(): Promise<void>` — orchestrates the full visited-eager indexing flow when a chat opens. Calls `extractCurrentChatMessages` and `enqueueMessages`. This is the missing connection between DOM extraction and the embedding queue.

**Minor functions**
`handleBeforeUnload(): void` · `detectClaudeAiVersion(): string` · `isExtensionEnabled(): Promise<boolean>`

---

### `keystroke-interceptor.ts`
Captures Cmd+F / Ctrl+F before the browser handles it and toggles the search panel.

**Key functions**
- `interceptFindKey(event: KeyboardEvent): void` — intercepts the keyboard event and suppresses native browser find
- `shouldIntercept(event: KeyboardEvent): boolean` — checks whether interception is appropriate for the current focus context
- `toggleSearchPanel(): void` — opens or closes the search panel based on current state

**Minor functions**
`isInTextInput(target: EventTarget | null): boolean` · `isModifierPressed(event: KeyboardEvent): boolean` · `getPlatformKey(): "meta" | "ctrl"` · `handleEscapeKey(event: KeyboardEvent): void`

> Enter is owned by the panel (`handleKeyboardNavigation` in search-panel.ts), not intercepted here. `handleEscapeKey` covers the document level only; Escape within the panel is also `handleKeyboardNavigation`'s.

---

### `dom-reader.ts`
Most fragile and most important module. All claude.ai-specific selectors live here so emergency patches only touch this file.

**Key functions**
- `extractCurrentChatMessages(): Message[]` — returns structured message objects for the open chat
- `extractSingleMessage(element: HTMLElement): Message` — converts one message DOM element into a typed object
- `isMessageStreaming(element: HTMLElement): boolean` — detects whether Claude is actively streaming a response
- `getCurrentChatId(): string` — pulls the chat identifier from the current URL or DOM
- `waitForStreamingToComplete(element: HTMLElement): Promise<void>` — resolves when a streaming message is fully rendered

**Minor functions**
`getMessageElements(): HTMLElement[]` · `parseMessageRole(element: HTMLElement): MessageRole | null` · `extractTimestamp(element: HTMLElement): number` · `extractMessagePosition(element: HTMLElement): number` · `getMessageId(element: HTMLElement): string` · `parseMarkdownContent(element: HTMLElement): string` · `isAttachmentMessage(element: HTMLElement): boolean` · `isErrorMessage(element: HTMLElement): boolean` · `getSelectorsForVersion(version: string): string[]`

> `dom-reader` imports `computeHash` from `shared/hash.ts` for content-hash needs. It does not define its own hash function.

---

### `chat-observer.ts`
Watches the chat DOM for new or changed messages using MutationObserver and forwards them for embedding.

**Key functions**
- `startObserving(): void` — begins watching the chat DOM for mutations
- `stopObserving(): void` — tears down the MutationObserver cleanly
- `handleMutation(mutations: MutationRecord[]): void` — analyses a batch of DOM mutations and determines what changed
- `handleNewMessage(message: Message): void` — invoked when a complete new message appears

**Minor functions**
`shouldProcessMutation(mutation: MutationRecord): boolean` · `isMessageNode(node: Node): boolean`

> `debounce` and `throttle` are imported from `shared/timing.ts`. They are no longer defined in this file.

---

### `search-panel.ts`
Creates and manages the search panel DOM element including the input, results, and all interactive states.

> Search executes on Enter keypress only, not on input change. Every search is a paid Voyage API call — live search is explicitly excluded from v1.

**Key functions**
- `createPanel(): void` — constructs the search panel DOM and injects it into the claude.ai page
- `renderResults(results: SearchResult[]): void` — displays ranked result cards with text previews
- `renderEmptyState(): void` — shows the no-relevant-matches message
- `renderErrorState(error: Error): void` — surfaces an error to the user with a retry affordance. Branches on error type: ApiKeyError shows an 'Open Settings' CTA; RateLimitError shows retry timing; NetworkError shows offline message.
- `renderLoadingState(): void` — shows progress indicator during embedding or searching
- `renderIndexingProgress(progress: IndexingProgress): void` — renders a progress indicator while the current chat is being indexed for the first time. Lets users search the partial index before indexing completes.
- `handleResultClick(result: SearchResult): void` — handles a user clicking a result card
- `handleKeyboardNavigation(event: KeyboardEvent): void` — arrow keys, Enter, and Escape within the panel

**Minor functions**
`destroyPanel(): void` · `showPanel(): void` · `hidePanel(): void` · `updateSearchInput(value: string): void` · `focusSearchInput(): void` · `highlightSelectedResult(index: number): void` · `buildResultCard(result: SearchResult): HTMLElement` · `formatTimestamp(ts: number): string` · `truncateText(text: string, max: number): string`

> All render code sets text via `textContent` — no `innerHTML` anywhere, which is why there is no escaping helper.

---

### `search-panel.module.css`
Scoped CSS Module styles for the search panel component — layout and appearance only. Theme values come from the custom properties defined in `panel.module.css`.
No functions.

---

### `result-jumper.ts`
Handles scrolling to and highlighting a specific message after the user clicks a search result.

**Key functions**
- `jumpToMessage(messageId: string): Promise<void>` — orchestrates scrolling and highlighting for a target message
- `scrollToElement(element: HTMLElement): void` — scrolls a specific element into view smoothly
- `highlightMessage(element: HTMLElement): void` — applies a temporary highlight animation to the target message
- `forceVirtualRender(targetPosition: number): Promise<void>` — triggers virtualised rendering for off-screen messages

**Minor functions**
`findMessageElement(messageId: string): HTMLElement | null` · `waitForElementInDom(messageId: string): Promise<HTMLElement>` · `removeAllHighlights(): void` · `getScrollPosition(): number`

---

### `panel.module.css`
Design tokens only: CSS custom properties for dark/light theming, consumed by the other content-side CSS modules. No component rules.
No functions.

---

## Background Script — `src/background/`
Service worker. Handles all logic that does not need direct page access: API calls, IndexedDB, analytics, settings.

---

### `index.ts`
Service worker entry point. Initialises all modules and handles Chrome extension lifecycle events.

**Key functions**
- `workerStartup(): Promise<void>` — initialises database, settings, and message router when the worker activates
- `registerLifecycleHandlers(): void` — handles onInstalled, onStartup, and onSuspend Chrome events. onInstalled handler opens onboarding/onboarding.html in a new tab on first install.

**Minor functions**
`handleSuspend(): void` · `handleResume(): void` · `logWorkerStartTime(): void` · `emitIndexingProgress(tabId: number, progress: IndexingProgress): void` — pushes indexing progress to the content script via chrome.tabs.sendMessage so the panel can show partial results

---

### `message-router.ts`
Top-level message dispatcher. Validates, routes, and responds to all incoming messages.

**Key functions**
- `handleMessage(message: ExtensionMessage, sender: chrome.runtime.MessageSender, sendResponse: (response: unknown) => void): boolean` — top-level dispatch for all incoming messages
- `routeContentScriptMessage(type: string, payload: unknown): Promise<unknown>` — routes search, index, and status messages from the content script
- `routeOptionsPageMessage(type: string, payload: unknown): Promise<unknown>` — routes settings, analytics, and key validation messages from the options page

**Minor functions**
`validateMessageShape(message: unknown): boolean` · `buildErrorResponse(error: Error): SearchResponse` · `isAuthorizedSender(sender: chrome.runtime.MessageSender): boolean`

---

### `voyage-client.ts`
Wraps all Voyage AI API interactions. Abstracted so switching providers only touches this file.

**Key functions**
- `embedDocuments(texts: string[]): Promise<Float32Array[]>` — embeds an array of message texts with input_type: document
- `embedQuery(text: string): Promise<Float32Array>` — embeds a single search query with input_type: query
- `rerank(query: string, candidates: string[]): Promise<RerankResult[]>` — calls the Voyage rerank endpoint with the query and top-K candidates, narrowed through `parseRerankResponse`. Throws `EmbeddingError` on an index outside the candidate array. Array order is rank order.
- `handleApiError(error: Error): void` — logs a failed Voyage call with scrubbed context (error name and status only). Logging half only — the retry decision belongs to `shouldRetry`, and surfacing to the caller's boundary.
- `retryWithBackoff<T>(fn: () => Promise<T>): Promise<T>` — wraps any request with exponential backoff and configurable retry count
- `validateApiKey(key: string): Promise<boolean>` — sends a minimal one-word embedding call to confirm the key is active. Used by both onboarding and options. Single source of truth for key validation.

**Minor functions**
`buildRequestHeaders(key: string): Record<string, string>` · `buildEmbeddingPayload(texts: string[], inputType: string): object` · `buildRerankPayload(query: string, candidates: string[]): object` · `postToVoyage(path: string, payload: object, key: string): Promise<unknown>` — module-private; the extension's only `fetch`. Owns the status→typed-error mapping (401/403 → `ApiKeyError`, 429 → `RateLimitError` with Retry-After, 5xx, connection failure, and a request that outruns the module-private REQUEST_TIMEOUT_MS → `NetworkError`, other non-2xx and a 2xx body that will not parse as JSON → `EmbeddingError`) and returns the body parsed but unvalidated · `logAndThrow(failure: VoyageError): never` — module-private; passes the error to `handleApiError` and rethrows it unchanged. The single exit for every failure `postToVoyage` produces, so a failure is logged exactly once before leaving the module · `parseEmbeddingResponse(response: unknown): Float32Array[]` — the embeddings trust boundary: validates the wire shape, throws `EmbeddingError` on a malformed body or a vector that is not `EMBEDDING_DIM` long · `parseRerankResponse(response: unknown): RerankResult[]` — the rerank trust boundary: validates the wire shape, throws `EmbeddingError` on a malformed body or an index that is not a whole number at or above zero (`rerank` checks the upper bound against the candidates it sent) · `isUnauthorized(status: number): boolean` · `isRateLimited(status: number): boolean` · `isServerError(status: number): boolean` · `shouldRetry(error: Error): boolean` · `calculateBackoffMs(attempt: number): number`

---

### `embedding-queue.ts`
Manages the queue of messages waiting to be embedded. Implements visited-eager indexing logic.

**Key functions**
- `enqueueMessages(messages: Message[], chatId: string): void` — adds new messages to the indexing queue
- `processQueue(): Promise<void>` — drains the queue in API-efficient batches while respecting rate limits. Does not use setInterval — MV3 service workers are killed after ~30s idle. Queue is drained synchronously on activation.
- `batchMessages(chunks: MessageChunk[]): MessageChunk[][]` — groups queued chunks into batches capped by both `MAX_BATCH_SIZE` and a cumulative `estimateTokenCount` budget, flushing on whichever binds first
- `isMessageAlreadyIndexed(messageId: string, contentHash: string): Promise<boolean>` — checks the database before re-embedding

**Minor functions**
`isQueueRunning(): boolean` · `pauseQueue(): void` · `resumeQueue(): void` · `getQueueDepth(): number` · `handleBatchSuccess(batch: MessageChunk[]): void` · `handleBatchFailure(batch: MessageChunk[], error: Error): void`

---

### `chunker.ts`
Handles message chunking. Splits long messages into overlapping chunks and bundles short ones for richer embeddings.

**Key functions**
- `chunkMessage(message: Message, predecessor: Message | null): MessageChunk[]` — produces one or more chunks from a message based on token length
- `estimateTokenCount(text: string): number` — approximates token count before sending to the API
- `splitAtSemanticBoundaries(text: string, maxTokens: number): string[]` — splits long text at paragraph or sentence breaks
- `bundleShortMessage(message: Message, predecessor: Message): MessageChunk` — concatenates a short user message with its predecessor for context
- `prependContextAnchor(chunkText: string, context: string): string` — adds a "User asked X. Claude responded:" prefix to chunks

**Minor functions**
`needsChunking(message: Message): boolean` · `findParagraphBoundaries(text: string): number[]` · `findSentenceBoundaries(text: string): number[]` · `calculateOverlap(maxTokens: number): number` · `segmentsBetweenBoundaries(text: string, boundaries: number[]): string[]` — module-private; turns either finder's breaks into the text between them, supplying the two ends the finders omit

---

### `text-cleaner.ts`
Pre-processes message text before embedding. Strips noise without removing meaningful content.

**Key functions**
- `cleanText(text: string): string` — top-level entry that runs all cleaning steps in sequence
- `stripFillerPhrases(text: string): string` — removes common AI filler like "Great question!" and "Sure, I can help with that"
- `normalizeWhitespace(text: string): string` — collapses multiple spaces, trims, and normalises newlines

**Module-level constants**
`fillerPhrasePatterns` · array of regex patterns matching common AI filler phrases stripped by `stripFillerPhrases`

---

### `search-engine.ts`
Orchestrates the full search flow from query input to reranked, enriched results.

**Key functions**
- `executeSearch(query: string, chatId: string): Promise<SearchResult[]>` — orchestrates the full query flow from input to ranked results
- `computeSimilarities(queryVector: Float32Array, candidates: EmbeddingRecord[]): ScoredChunk[]` — runs cosine similarity loop across all stored embeddings
- `applyThresholdAndTopK(scored: ScoredChunk[]): ScoredChunk[]` — filters results below the relevance threshold and keeps top N
- `deduplicateChunks(results: ScoredChunk[]): ScoredChunk[]` — collapses multiple chunks from the same parent message into one result
- `enrichResults(results: ScoredChunk[]): SearchResult[]` — attaches previews, role, timestamp, and position metadata to results, and is the only place a `SearchResult` is built

**Module-level types**
`ScoredChunk` · `{ record: EmbeddingRecord; score: number }` — a candidate mid-pipeline, carried between stages instead of `SearchResult` because rerank needs each chunk's full text and a `SearchResult` holds only a truncated preview. Module-local, not part of `shared/types.ts` — it never crosses a context boundary.

**Minor functions**
`buildPreview(record: EmbeddingRecord): string` · `applyTiebreakers(results: SearchResult[]): SearchResult[]` · `recencyBoost(result: SearchResult): number` · `keywordOverlapScore(query: string, text: string): number`

> `applyTiebreakers`, `recencyBoost`, and `keywordOverlapScore` are post-eval tuning, not v1. Nothing calls them, and nothing should until `npm run eval` gives an MRR baseline showing rerank order needs adjusting. All three would take `ScoredChunk`, not `SearchResult`, to run before enrichment.

---

### `similarity.ts`
Pure mathematical functions for vector comparison. Isolated for testability and future optimisation.

**Key functions**
- `cosineSimilarity(vecA: Float32Array, vecB: Float32Array): number` — computes cosine similarity for two pre-normalised vectors (simplifies to dot product)
- `dotProduct(vecA: Float32Array, vecB: Float32Array): number` — multiplies and sums two Float32Arrays element-wise

**Minor functions**
`normalizeVector(vec: Float32Array): Float32Array` · `magnitude(vec: Float32Array): number`

---

### `database.ts`
Wraps IndexedDB via Dexie.js. Defines the schema, handles migrations, and exposes typed query methods.

**Key functions**
- `init(): Promise<void>` — opens the IndexedDB connection, runs pending migrations, and attaches indices. Also calls navigator.storage.persist() to request durable storage.
- `storeEmbeddings(records: EmbeddingRecord[]): Promise<void>` — writes a batch of embedding records in one transaction, first deleting each batched message's existing chunks so a message that re-chunks to fewer pieces leaves no stale chunks behind
- `getEmbeddingsForChat(chatId: string): Promise<EmbeddingRecord[]>` — loads all embeddings for a specific chat
- `isMessageIndexed(messageId: string, contentHash: string): Promise<boolean>` — keys-only index check. Does not load Float32Array data. Used by the queue before re-embedding.
- `markChatIndexed(chatId: string, timestamp: number): Promise<void>` — updates chat-level indexing metadata
- `clearAll(): Promise<void>` — wipes all stored embeddings and metadata
- `getStorageStats(): Promise<{ count: number; bytes: number }>` — returns total record count and estimated storage usage in bytes
- `runMigrations(currentVersion: number): Promise<void>` — applies schema changes on database version upgrade

**Minor functions**
`defineSchema(): void` · `getOrCreateChat(chatId: string): Promise<ChatMetadata>` · `estimateRecordSize(record: EmbeddingRecord): number`

---

### `query-cache.ts`
In-memory LRU cache for recent query embeddings. Prevents redundant API calls on repeated searches.

**Key functions**
- `get(query: string): Float32Array | null` — looks up a cached embedding by the raw query string
- `set(query: string, embedding: Float32Array): void` — stores a query embedding with a TTL expiration timestamp
- `evictExpired(): void` — lazy eviction — called inside get() and set() rather than on a timer. MV3 service workers do not survive setInterval across sleep cycles.

**Minor functions**
`isExpired(timestamp: number): boolean` · `enforceMaxSize(): void`

---

### `analytics.ts`
Tracks search quality signals locally. Computes MRR, records behavioural events (clicks, dwell, refinement) and intrinsic result-quality signals (score distribution) for the options dashboard.

**Key functions**
- `recordSearch(queryHash: string, resultCount: number): void` — logs a search event with anonymised query hash and result count
- `recordClick(queryHash: string, position: number): void` — logs a result click at a specific rank position
- `recordDwellTime(queryHash: string, position: number, ms: number): void` — logs how long a user spent on a clicked result before moving on
- `recordRefinement(queryHash: string, refinementScore: number): void` — logs a query refinement as a dissatisfaction signal. Stores only the derived score; raw query text is never persisted.
- `recordResultQuality(queryHash: string, topScore: number, scoreSpread: number): void` — logs the rerank score distribution at query time (top score and top-to-median gap) as an intrinsic, content-free failure signal.
- `computeMRR(): Promise<number>` — computes Mean Reciprocal Rank across recent search events

**Minor functions**
`anonymizeQuery(query: string): string` · `getRecentEvents(): Promise<AnalyticsEvent[]>` · `aggregateMetrics(): Promise<{ searchCount: number; clickThroughRate: number; mrr: number }>` · `pruneOldEvents(): void` · `hydrate(): Promise<void>` — module-private, memoized; loads the stored buffer into memory once per worker, dropping events that fail validation (storage is a trust boundary) · `persist(): Promise<void>` — module-private; snapshots the pruned buffer back to `chrome.storage.local` · `persistInBackground(): void` — module-private; the single `.catch()` behind the fire-and-forget write the five synchronous `record*` functions make

> `anonymizeQuery` wraps `computeHash` from `shared/hash.ts`. Do not reimplement hashing here.

> **Persistence.** The event buffer lives in memory and is mirrored to `chrome.storage.local` under its own key, because an MV3 service worker is killed after ~30s idle and the dashboard tracks long-term quality. The five `record*` functions stay synchronous — they push, prune, then fire `persist()` with its own `.catch()`; the readers `await hydrate()` first. Writes are whole-buffer snapshots, so a lost write cannot lose an update. `settings.clearAllSettings()` clears the namespace, so a factory reset erases analytics too — ratified, and `clearIndex` still leaves it alone.

---

### `settings.ts`
Single access point for all user settings in chrome.storage.local. Other modules never touch storage directly.

**Key functions**
- `getApiKey(): Promise<string | null>` — reads the Voyage API key from chrome.storage.local
- `setApiKey(key: string): Promise<void>` — validates and writes the API key
- `getSettings(): Promise<Settings>` — reads all user settings as a typed Settings object
- `updateSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void>` — updates a single setting; key and value are correlated, matching the `updateSetting` message variant in types.ts
- `clearAllSettings(): Promise<void>` — resets all settings to factory defaults

**Minor functions**
`getDefaultSettings(): Settings` · `isFirstRun(): Promise<boolean>` · `markFirstRunComplete(): Promise<void>`

---

## Options Page — `src/options/`
Settings UI, analytics dashboard, API key management, and local data controls.

---

### `options.html`
Page shell. Structure only, no functions.

---

### `options.ts`
Logic for the options page. All settings interactions, key validation, and analytics display.

**Key functions**
- `loadCurrentSettings(): Promise<void>` — populates all form fields from stored settings on page load
- `saveApiKey(key: string): Promise<void>` — validates the key via `validateApiKey` (voyage-client, through the message router) then persists it
- `clearIndex(): Promise<void>` — wipes only the IndexedDB embedding data. Preserves the API key and all settings. Use when the user wants to re-index without re-onboarding.
- `resetEverything(): Promise<void>` — wipes IndexedDB, all settings, and the API key. Equivalent to a factory reset. Shows a confirmation dialog before proceeding.
- `renderAnalyticsDashboard(): Promise<void>` — displays local MRR, search count, and usage patterns
- `showStorageUsage(): Promise<void>` — calculates and displays current IndexedDB storage consumption

**Minor functions**
`handleFormSubmit(event: Event): void` · `showConfirmationDialog(message: string): Promise<boolean>` · `showSuccessToast(message: string): void` · `showErrorToast(message: string): void` · `formatBytes(bytes: number): string` · `bindEventListeners(): void`

---

### `options.module.css`
Styles for the options page. No functions.

---

## Onboarding — `src/onboarding/`
First-run wizard that guides new users through Voyage API key setup.

---

### `onboarding.html`
Wizard page shell. Structure only, no functions.

---

### `onboarding.ts`
Multi-step wizard logic. Guides the user from install to first successful search in under 3 minutes.

**Key functions**
- `goToStep(n: number): void` — navigates between wizard steps with state preservation
- `validateAndSaveKey(key: string): Promise<void>` — calls `validateApiKey` from voyage-client via the message router instead of running its own test embedding, then persists the key on success
- `markOnboardingComplete(): Promise<void>` — sets a completion flag so the wizard does not show again

**Minor functions**
`openVoyageSignup(): void` · `copyToClipboard(text: string): Promise<void>` · `showStepError(message: string): void` · `updateProgressIndicator(step: number): void` · `bindStepEventListeners(): void`

---

### `onboarding.module.css`
Wizard styles. No functions.

---

## Shared Modules — `src/shared/`
Code used across content script, background script, and options page. No module imports from above.

---

### `constants.ts`
All magic numbers and strings. The single place to tune thresholds, limits, and model names.

Named exports (no functions):
`SIMILARITY_THRESHOLD` · `RERANK_TOP_K` · `SEARCH_TOP_K` · `PREVIEW_MAX_CHARS` — longest preview a `SearchResult` carries to the content script · `MAX_BATCH_SIZE` · `MAX_BATCH_TOKENS` — per-request token ceiling for an indexing batch, set by the free tier's 10K TPM rather than the 1M hard cap · `MAX_TOKENS_PER_CHUNK` · `CHUNK_OVERLAP_RATIO` · `SHORT_MESSAGE_THRESHOLD` · `VOYAGE_MODEL` · `VOYAGE_RERANK_MODEL` — Voyage rerankers are a separate model family (`rerank-2.5-lite`); `VOYAGE_MODEL` is not a valid reranker and must never be reused for rerank calls · `EMBEDDING_DIM` — Matryoshka output dimension (256/512/1024/2048), pinned to 1024; storage schema and similarity math must both reference this constant, never a hardcoded literal · `VOYAGE_API_URL` · `QUERY_CACHE_TTL_MS` · `QUERY_CACHE_MAX_SIZE` · `DB_VERSION` · `ANALYTICS_MAX_EVENTS`

---

### `types.ts`
TypeScript interfaces shared across all modules.

Named exports (no functions):
`MessageRole` — union of the roles a claude.ai message can carry (`user` | `assistant`); the `role` field on `Message`, `MessageChunk`, `EmbeddingRecord`, and `SearchResult` references this rather than restating the union, so widening it is a one-line change that the compiler then propagates to every consumer · `Message` · `MessageChunk` — `text` is the message's own words and `contextPrefix` the borrowed lead-in (a bundled predecessor's tail, or the “User asked …” anchor), empty string when there is none; what goes to Voyage is `contextPrefix + text`, and the halves are kept apart so a result card can show the message without the text it was embedded beside · `EmbeddingRecord` — carries the same `text`/`contextPrefix` split into storage · `SearchResult` — `preview` is cut from the front of `text`, `contextPreview` from the end of `contextPrefix`, which is the part running into the message · `Settings` · `AnalyticsEvent` — discriminated union over recorded event kinds (`search`, `click`, `dwell`, `refinement`, `resultQuality`); each variant carries only its own fields, no shared optionals · `ChatMetadata` · `VoyageEmbeddingResponse` · `VoyageRerankResponse` · `RerankResult` — parsed rerank output (`{ index, score }`); `index` is the position in the top-20 candidate array sent, `score` is the wire's `relevance_score`; results arrive pre-sorted descending so array order is rank order · `ExtensionMessage` — discriminated union of all message types routed through message-router · `SearchRequest` — payload sent from content script to background to trigger a search · `SearchResponse` — payload returned from background to content script with ranked results · `IndexingProgress` — progress update pushed from background to content script during indexing

---

### `timing.ts`
Generic timing utilities used across content and background scripts.

**Key functions**
- `debounce<T extends (...args: never[]) => void>(fn: T, ms: number): T` — returns a debounced version of fn that delays execution until ms have elapsed since the last call
- `throttle<T extends (...args: never[]) => void>(fn: T, ms: number): T` — returns a throttled version of fn that executes at most once per ms window

The constraint is `never[]`, not `unknown[]`: parameters are checked contravariantly, so an `unknown` parameter demands the callback accept anything, and a realistic caller like `(text: string) => void` is rejected with TS2345. `never` is assignable to every parameter type, which is what makes the generic passthrough work. `any[]` would also compile but is banned.

---

### `logger.ts`
Centralised logging with automatic content scrubbing to prevent data leakage in error logs.

**Key functions**
- `log(level: string, message: string, context: object): void` — primary logging entry with automatic sensitive-data scrubbing
- `scrubSensitiveData(obj: object): object` — removes API keys, message content, and user identifiers from log entries
- `setVerbosity(level: string): void` — sets the minimum log level for output

**Minor functions**
`shouldLog(level: string): boolean` · `formatLogEntry(level: string, message: string): string`

**Module-level constants**
`redactPatterns` · array of regex patterns identifying sensitive substrings (API keys, identifiers) to scrub from log output · `SAFE_CONTEXT_KEYS` · allowlist of context keys whose values may be logged (counts, durations, status codes, error names)

Scrubbing is **default-deny**: a context value survives only if its key is in `SAFE_CONTEXT_KEYS`, and everything else is replaced wholesale. Patterns alone cannot enforce "raw message text is never logged" — prose has no matchable shape — so the allowlist is what carries that guarantee, and `redactPatterns` is the second layer that catches key-shaped strings inside values that did survive. Adding a key to the allowlist is a deliberate security decision; identifiers such as `chatId` are deliberately absent.

---

### `hash.ts`
Non-cryptographic hashing for content change detection.

**Key functions**
- `computeHash(text: string): string` — produces a deterministic hash of a string for edit detection

---

### `errors.ts`
Custom typed error classes for branching error handling across the codebase. The four raised by Voyage calls extend `VoyageError`, which carries the HTTP status the call came back with — `undefined` when there was no response to take one from. `StorageError` and `DatabaseError` extend `Error` directly.

Named exports (no functions):
`VoyageError` · `ApiKeyError` · `RateLimitError` · `NetworkError` · `StorageError` · `EmbeddingError` · `DatabaseError`

---

### `css-modules.d.ts` — lives at `src/`, not `src/shared/`
Ambient wildcard declaration so TypeScript accepts `*.module.css` imports; esbuild does the actual bundling. No functions.

---

## Config & Root — `/`

| File | Purpose |
|------|---------|
| `manifest.json` | MV3 extension declaration. Permissions, host rules, script registration. |
| `package.json` | npm dependencies, build scripts, esbuild config entry. |
| `tsconfig.json` | TypeScript strict mode compiler config. |
| `.gitignore` | Excludes dist/, node_modules/, .env. |
| `LICENSE` | MIT licence. |
| `README.md` | Install instructions, Voyage AI setup, privacy disclosure. |

---

## Build Output — `dist/`

| File / Folder | Contents |
|---------------|---------|
| `content.js` | Bundled content script. All of src/content/ plus shared. |
| `background.js` | Bundled service worker. All of src/background/ plus shared. |
| `options/` | Compiled options page (HTML + JS + CSS). |
| `onboarding/` | Compiled onboarding wizard (HTML + JS + CSS). |
| `icons/` | Extension icons at 16, 32, 48, and 128px PNG. Not yet produced — needs a manifest `icons` entry and a build copy step when added. |
