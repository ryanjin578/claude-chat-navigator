import { QUERY_CACHE_MAX_SIZE, QUERY_CACHE_TTL_MS } from "../shared/constants";

// Holds the last few query embeddings in memory so retyping or reopening a search does not pay
// Voyage for a vector it already has. Sits in front of voyage-client.embedQuery, never inside it.
// Nothing here runs on a timer: an MV3 service worker is killed after ~30s idle, taking both the
// cache and any setInterval with it, so eviction happens on the calls themselves.

// SECURITY: the raw query is the key, which is allowed only because this map is in memory and dies
// with the worker. Nothing here is persisted or logged — analytics gets the hashed query instead.

type CachedEmbedding = { embedding: Float32Array; storedAt: number };

const cache = new Map<string, CachedEmbedding>();

// True when an entry stored at this time is past QUERY_CACHE_TTL_MS and must not be served. An
// embedding does not go stale on its own — the TTL is a memory bound, not a correctness one.
export function isExpired(timestamp: number): boolean {
	return Date.now() - timestamp > QUERY_CACHE_TTL_MS;
}

// Drops least-recently-used entries until the cache is within QUERY_CACHE_MAX_SIZE. Insertion
// order is the recency order, since get re-inserts the entry it returns.
export function enforceMaxSize(): void {
	if (cache.size > QUERY_CACHE_MAX_SIZE) {
		for (const key of cache.keys()) {
			cache.delete(key);

			if (cache.size <= QUERY_CACHE_MAX_SIZE) {
				break;
			}
		}
	}
}

// Drops every entry past its TTL. Called from get and set rather than a timer, which is the whole
// reason the cache needs no lifecycle of its own.
export function evictExpired(): void {
	for (const [key, value] of cache) {
		if (isExpired(value.storedAt)) cache.delete(key);
	}
}

// Caches this query's embedding, stamped with the time it was stored, replacing any existing entry
// for the same query. Evicts on the way in — expired first, then oldest — so the map cannot outgrow
// QUERY_CACHE_MAX_SIZE no matter how long the worker survives.
export function set(query: string, embedding: Float32Array): void {
	evictExpired();
	cache.set(query, { embedding, storedAt: Date.now() });
	enforceMaxSize();
}

// The cached vector for this exact query, or null when there is no live entry — a miss and an
// expired hit are the same answer, and the caller just embeds again. Counts as a use, so the entry
// it returns becomes the most recently used one and outlives older neighbours under eviction.
export function get(query: string): Float32Array | null {
	evictExpired();

	const cachedEmbedding = cache.get(query);

	if (cachedEmbedding !== undefined) {
		cache.delete(query);
		cache.set(query, {
			embedding: cachedEmbedding.embedding,
			storedAt: Date.now(),
		});
		return cachedEmbedding.embedding;
	}

	return null;
}
