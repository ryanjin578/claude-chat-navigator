// SECURITY: the only outbound host in the extension; must match manifest host_permissions.
// ASSUMPTION: base URL is not recorded in docs/voyage-integration.md — confirm before the network phase.
export const VOYAGE_API_URL = "https://api.voyageai.com/v1";

export const VOYAGE_MODEL = "voyage-4-lite";
export const VOYAGE_RERANK_MODEL = "rerank-2.5-lite";

// Matryoshka choice (256/512/1024/2048). Storage schema and similarity math both key off this.
export const EMBEDDING_DIM = 1024;

// Hard API cap for voyage-4-lite, not a tuning knob. The 1M-token cap per request is the
// other half of this limit and binds separately once the batcher exists.
export const MAX_BATCH_SIZE = 1000;

// Per-request token ceiling for an indexing batch, set by the free tier's 10K TPM rather than the
// 1M hard cap: a request bigger than the per-minute budget is rate-limited on every retry.
export const MAX_BATCH_TOKENS = 10_000;

export const SEARCH_TOP_K = 20;
export const RERANK_TOP_K = 10;
export const SIMILARITY_THRESHOLD = 0.55;

// Longest preview a result carries to the content script. A payload bound, not a layout one — the
// result card does its own visual truncation.
export const PREVIEW_MAX_CHARS = 240;

export const MAX_TOKENS_PER_CHUNK = 400;
export const CHUNK_OVERLAP_RATIO = 0.15;
export const SHORT_MESSAGE_THRESHOLD = 50;

export const INDEXING_BATCH_SIZE = 20;

export const QUERY_CACHE_TTL_MS = 15 * 60 * 1000;
export const QUERY_CACHE_MAX_SIZE = 50;

export const DB_VERSION = 1;
export const ANALYTICS_MAX_EVENTS = 1000;
