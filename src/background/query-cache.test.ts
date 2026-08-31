import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { QUERY_CACHE_MAX_SIZE, QUERY_CACHE_TTL_MS } from "../shared/constants";

// The cache is module-level state with no clear() in the inventory, so each test re-imports the
// module for a fresh map rather than sharing one across the file. Time is faked for the same
// reason the TTL exists at all: nothing here should depend on a test taking real minutes.

let queryCache: typeof import("./query-cache");

const BASE_TIME = 1_700_000_000_000;

beforeEach(async () => {
	vi.resetModules();
	queryCache = await import("./query-cache");
	vi.useFakeTimers();
	vi.setSystemTime(BASE_TIME);
});

afterEach(() => {
	vi.useRealTimers();
});

function vector(seed: number): Float32Array {
	return Float32Array.from([seed, seed + 1, seed + 2, seed + 3]);
}

test("get returns null for a query that was never cached", () => {
	expect(queryCache.get("how do I cancel")).toBeNull();
});

test("a cached embedding comes back byte-identical", () => {
	const embedding = vector(1);

	queryCache.set("how do I cancel", embedding);

	expect(queryCache.get("how do I cancel")).toEqual(embedding);
});

test("get is keyed on the exact query text", () => {
	queryCache.set("how do I cancel", vector(1));

	expect(queryCache.get("how do i cancel")).toBeNull();
});

test("set replaces the embedding for a query already cached", () => {
	queryCache.set("how do I cancel", vector(1));
	queryCache.set("how do I cancel", vector(9));

	expect(queryCache.get("how do I cancel")).toEqual(vector(9));
});

test("isExpired is false at the moment of storage and true past the TTL", () => {
	expect(queryCache.isExpired(BASE_TIME)).toBe(false);

	vi.setSystemTime(BASE_TIME + QUERY_CACHE_TTL_MS + 1);

	expect(queryCache.isExpired(BASE_TIME)).toBe(true);
});

// An expired hit and a miss are the same answer to the caller: embed it again.
test("an entry past its TTL is not returned", () => {
	queryCache.set("how do I cancel", vector(1));

	vi.setSystemTime(BASE_TIME + QUERY_CACHE_TTL_MS + 1);

	expect(queryCache.get("how do I cancel")).toBeNull();
});

test("evictExpired drops expired entries and keeps live ones", () => {
	queryCache.set("stale query", vector(1));

	vi.setSystemTime(BASE_TIME + QUERY_CACHE_TTL_MS - 1);
	queryCache.set("fresh query", vector(2));

	vi.setSystemTime(BASE_TIME + QUERY_CACHE_TTL_MS + 1);
	queryCache.evictExpired();

	expect(queryCache.get("stale query")).toBeNull();
	expect(queryCache.get("fresh query")).toEqual(vector(2));
});

// The cap is what keeps a long-lived worker from holding every query of a session at 4 KB a vector.
test("the cache never grows past QUERY_CACHE_MAX_SIZE", () => {
	for (let i = 0; i <= QUERY_CACHE_MAX_SIZE; i++) {
		queryCache.set(`query ${i}`, vector(i));
	}

	expect(queryCache.get("query 0")).toBeNull();
	expect(queryCache.get(`query ${QUERY_CACHE_MAX_SIZE}`)).toEqual(
		vector(QUERY_CACHE_MAX_SIZE),
	);
});

// The difference between an LRU and a plain FIFO queue, and the reason get re-inserts its hit: a
// query searched over and over must not be evicted by queries typed once.
test("a hit refreshes recency, so the refreshed entry survives eviction", () => {
	for (let i = 0; i < QUERY_CACHE_MAX_SIZE; i++) {
		queryCache.set(`query ${i}`, vector(i));
	}

	queryCache.get("query 0");
	queryCache.set("newest query", vector(999));

	expect(queryCache.get("query 0")).toEqual(vector(0));
	expect(queryCache.get("query 1")).toBeNull();
});

// > vs >= at the boundary. Neither direction is harmful for a memory bound, but an entry that is
// exactly QUERY_CACHE_TTL_MS old is live, and a later refactor should have to say so out loud.
test("an entry is still live at exactly the TTL", () => {
	vi.setSystemTime(BASE_TIME + QUERY_CACHE_TTL_MS);

	expect(queryCache.isExpired(BASE_TIME)).toBe(false);
});

// The size test above proves only that the map shrank. This proves it shrank from the correct end:
// a break condition that overshot would drop live entries and still keep the cache under the cap.
test("eviction drops the oldest entry and keeps every newer one", () => {
	for (let i = 0; i <= QUERY_CACHE_MAX_SIZE; i++) {
		queryCache.set(`query ${i}`, vector(i));
	}

	expect(queryCache.get("query 0")).toBeNull();

	for (let i = 1; i <= QUERY_CACHE_MAX_SIZE; i++) {
		expect(queryCache.get(`query ${i}`)).toEqual(vector(i));
	}
});

// get restamps the entry it returns, so the TTL measures time since last use rather than time since
// the Voyage call — a query searched every few minutes never expires. Pinned because it is a choice.
test("a read restarts the TTL", () => {
	queryCache.set("how do I cancel", vector(1));

	vi.setSystemTime(BASE_TIME + QUERY_CACHE_TTL_MS - 1);
	expect(queryCache.get("how do I cancel")).toEqual(vector(1));

	vi.setSystemTime(BASE_TIME + QUERY_CACHE_TTL_MS + 1);

	expect(queryCache.get("how do I cancel")).toEqual(vector(1));
});
