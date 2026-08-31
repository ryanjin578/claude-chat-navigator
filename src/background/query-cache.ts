import { QUERY_CACHE_MAX_SIZE, QUERY_CACHE_TTL_MS } from "../shared/constants";

// Last few query embeddings, in memory, so retyping or reopening a search doesn't re-pay Voyage.
// No timers — an MV3 worker dies after ~30s idle, so eviction rides on the calls themselves.

// SECURITY: raw query as the key is allowed only because this map is memory-only and dies with the
// worker. Never persisted, never logged — analytics gets the hashed query.

type CachedEmbedding = { embedding: Float32Array; storedAt: number };

const cache = new Map<string, CachedEmbedding>();

export function isExpired(timestamp: number): boolean {
	return Date.now() - timestamp > QUERY_CACHE_TTL_MS;
}

// Drops least-recently-used entries until the cache is within QUERY_CACHE_MAX_SIZE.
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

// Drops every entry past its TTL.
export function evictExpired(): void {
	for (const [key, value] of cache) {
		if (isExpired(value.storedAt)) cache.delete(key);
	}
}

// Caches this query's embedding, evicting on the way in to stay within QUERY_CACHE_MAX_SIZE.
export function set(query: string, embedding: Float32Array): void {
	evictExpired();
	cache.set(query, { embedding, storedAt: Date.now() });
	enforceMaxSize();
}

// Cached vector for this exact query, or null when there is no live entry. Re-inserts the hit so
// it counts as most recently used; Map.set alone would leave it at the oldest end.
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
