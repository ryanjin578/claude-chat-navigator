import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ANALYTICS_MAX_EVENTS } from "../shared/constants";
import { computeHash } from "../shared/hash";
import type { AnalyticsEvent } from "../shared/types";

// The buffer is module-level state with no reset in the inventory, so each test re-imports the
// module for an empty one rather than sharing it across the file. Storage is faked per test too,
// since the buffer is now mirrored there — and a fresh module with a pre-seeded map is exactly the
// "worker woke up again" case worth testing.

// The third copy of settings.test.ts's chrome.storage fake, which is the rule-of-three point where
// it should move to a shared fixture. Left in place deliberately: a fixture file is a new module
// and STRUCTURE.md has no home for it, so it is raised rather than created.
function installStorageFake(): Map<string, unknown> {
	const stored = new Map<string, unknown>();

	const local = {
		async get(
			keys?: string | string[] | null,
		): Promise<Record<string, unknown>> {
			const wanted =
				keys === undefined || keys === null
					? [...stored.keys()]
					: typeof keys === "string"
						? [keys]
						: keys;

			const found: Record<string, unknown> = {};
			for (const key of wanted) {
				if (stored.has(key)) found[key] = stored.get(key);
			}
			return found;
		},
		async set(items: Record<string, unknown>): Promise<void> {
			for (const [key, value] of Object.entries(items)) stored.set(key, value);
		},
		async remove(keys: string | string[]): Promise<void> {
			for (const key of typeof keys === "string" ? [keys] : keys) {
				stored.delete(key);
			}
		},
		async clear(): Promise<void> {
			stored.clear();
		},
	};

	(globalThis as { chrome?: unknown }).chrome = { storage: { local } };

	return stored;
}

const EVENTS_STORAGE_KEY = "analyticsEvents";

let analytics: typeof import("./analytics");
let stored: Map<string, unknown>;

const BASE_TIME = 1_700_000_000_000;

// Waits for the fire-and-forget persist the record* functions start. They are synchronous by
// contract, so a test that asserts on storage has to let the microtask queue drain first.
async function flushPersist(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0);
}

beforeEach(async () => {
	vi.resetModules();
	stored = installStorageFake();
	analytics = await import("./analytics");
	vi.useFakeTimers();
	vi.setSystemTime(BASE_TIME);
});

afterEach(() => {
	vi.useRealTimers();
});

test("anonymizeQuery is the shared hash, not a second implementation", async () => {
	expect(analytics.anonymizeQuery("how do I cancel")).toBe(
		computeHash("how do I cancel"),
	);
});

test("getRecentEvents is empty before anything is recorded", async () => {
	expect(await analytics.getRecentEvents()).toEqual([]);
});

test("recordSearch stores the hash, the result count, and when it happened", async () => {
	analytics.recordSearch("hash-1", 7);

	expect(await analytics.getRecentEvents()).toEqual([
		{
			type: "search",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			resultCount: 7,
		},
	]);
});

test("recordClick stores the rank that was clicked", async () => {
	analytics.recordClick("hash-1", 2);

	expect(await analytics.getRecentEvents()).toEqual([
		{ type: "click", queryHash: "hash-1", timestamp: BASE_TIME, position: 2 },
	]);
});

test("recordDwellTime stores the rank and how long it held the user", async () => {
	analytics.recordDwellTime("hash-1", 0, 4_500);

	expect(await analytics.getRecentEvents()).toEqual([
		{
			type: "dwell",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			position: 0,
			ms: 4_500,
		},
	]);
});

test("recordRefinement stores the derived score and nothing else", async () => {
	analytics.recordRefinement("hash-1", 0.8);

	expect(await analytics.getRecentEvents()).toEqual([
		{
			type: "refinement",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			refinementScore: 0.8,
		},
	]);
});

test("recordResultQuality stores the top score and its spread", async () => {
	analytics.recordResultQuality("hash-1", 0.91, 0.34);

	expect(await analytics.getRecentEvents()).toEqual([
		{
			type: "resultQuality",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			topScore: 0.91,
			scoreSpread: 0.34,
		},
	]);
});

test("events are kept in the order they were recorded", async () => {
	analytics.recordSearch("hash-1", 3);
	vi.setSystemTime(BASE_TIME + 1_000);
	analytics.recordClick("hash-1", 0);

	expect(
		(await analytics.getRecentEvents()).map((event) => event.type),
	).toEqual(["search", "click"]);
});

// SECURITY: the property the whole hashing decision exists to hold. Nothing readable is buffered.
test("no event carries the query text it came from", async () => {
	const query = "how do I cancel my subscription";

	analytics.recordSearch(analytics.anonymizeQuery(query), 3);
	analytics.recordRefinement(analytics.anonymizeQuery(query), 0.8);

	expect(JSON.stringify(await analytics.getRecentEvents())).not.toContain(
		query,
	);
});

test("getRecentEvents hands back a copy, not the live buffer", async () => {
	analytics.recordSearch("hash-1", 3);

	(await analytics.getRecentEvents()).length = 0;

	expect(await analytics.getRecentEvents()).toHaveLength(1);
});

// The bound is what stops a worker that survives a long session from growing without limit.
test("the buffer never grows past ANALYTICS_MAX_EVENTS", async () => {
	for (let i = 0; i < ANALYTICS_MAX_EVENTS + 10; i++) {
		analytics.recordSearch(`hash-${i}`, 1);
	}

	expect(await analytics.getRecentEvents()).toHaveLength(ANALYTICS_MAX_EVENTS);
});

test("pruning drops the oldest events and keeps the newest", async () => {
	for (let i = 0; i < ANALYTICS_MAX_EVENTS + 1; i++) {
		analytics.recordSearch(`hash-${i}`, 1);
	}

	const hashes = (await analytics.getRecentEvents()).map(
		(event) => event.queryHash,
	);

	expect(hashes).not.toContain("hash-0");
	expect(hashes).toContain(`hash-${ANALYTICS_MAX_EVENTS}`);
});

test("computeMRR is 0 before anything has been searched", async () => {
	expect(await analytics.computeMRR()).toBe(0);
});

test("a click on the top result scores a full 1", async () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 0);

	expect(await analytics.computeMRR()).toBe(1);
});

// The reciprocal is what makes rank 2 worth half of rank 1 rather than a linear step down.
test("a click on the second result scores a half", async () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 1);

	expect(await analytics.computeMRR()).toBe(0.5);
});

test("a search nobody clicked scores 0 and still counts in the average", async () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 0);
	analytics.recordSearch("hash-2", 5);

	expect(await analytics.computeMRR()).toBe(0.5);
});

// Two clicks on one search means the user found the good result at the better of the two ranks.
test("computeMRR takes the best rank when a search was clicked more than once", async () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 3);
	analytics.recordClick("hash-1", 1);

	expect(await analytics.computeMRR()).toBe(0.5);
});

// The same text searched twice is two searches. Crediting both from one click is what a buffer
// keyed only by query hash does, and it inflates the headline number the dashboard leads with.
test("a repeated query scores each of its searches separately", async () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 0);
	analytics.recordSearch("hash-1", 5);

	expect(await analytics.computeMRR()).toBe(0.5);
});

test("clicks are attributed to their own query, not a neighbouring one", async () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordSearch("hash-2", 5);
	analytics.recordClick("hash-2", 0);

	expect(await analytics.computeMRR()).toBe(0.5);
});

test("aggregateMetrics reports the search count, click-through rate, and MRR", async () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 1);
	analytics.recordSearch("hash-2", 5);

	expect(await analytics.aggregateMetrics()).toEqual({
		searchCount: 2,
		clickThroughRate: 0.5,
		mrr: 0.25,
	});
});

test("aggregateMetrics reports zeroes rather than NaN on an empty buffer", async () => {
	expect(await analytics.aggregateMetrics()).toEqual({
		searchCount: 0,
		clickThroughRate: 0,
		mrr: 0,
	});
});

function storedEvents(): unknown {
	return stored.get(EVENTS_STORAGE_KEY);
}

test("a recorded event reaches storage without the caller awaiting anything", async () => {
	analytics.recordSearch("hash-1", 3);

	await flushPersist();

	expect(storedEvents()).toEqual([
		{
			type: "search",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			resultCount: 3,
		},
	]);
});

// The whole reason this module persists: an MV3 worker is killed after ~30s idle, and a fresh
// module with the old storage behind it is exactly what the next search sees.
test("a new worker reads back the events the previous one recorded", async () => {
	analytics.recordSearch("hash-1", 3);
	analytics.recordClick("hash-1", 0);
	await flushPersist();

	vi.resetModules();
	analytics = await import("./analytics");

	expect(await analytics.getRecentEvents()).toHaveLength(2);
	expect(await analytics.computeMRR()).toBe(1);
});

// The ordering hazard behind persist() awaiting hydrate(): a record on a cold worker must not
// snapshot its one event over everything already stored.
test("recording on a cold worker does not clobber the stored buffer", async () => {
	const earlier: AnalyticsEvent[] = [
		{
			type: "search",
			queryHash: "hash-old",
			timestamp: BASE_TIME - 1,
			resultCount: 2,
		},
	];
	stored.set(EVENTS_STORAGE_KEY, earlier);

	vi.resetModules();
	analytics = await import("./analytics");

	analytics.recordSearch("hash-new", 3);
	await flushPersist();

	const hashes = (await analytics.getRecentEvents()).map(
		(event) => event.queryHash,
	);

	expect(hashes).toEqual(["hash-old", "hash-new"]);
	expect(storedEvents()).toHaveLength(2);
});

// Storage is a trust boundary: a buffer written by an older version can hold shapes this build
// does not understand, and one bad row must not take the good ones with it.
test("events that fail validation are dropped on hydrate, the rest survive", async () => {
	stored.set(EVENTS_STORAGE_KEY, [
		{
			type: "search",
			queryHash: "hash-good",
			timestamp: BASE_TIME,
			resultCount: 2,
		},
		{ type: "search", queryHash: "hash-bad", timestamp: BASE_TIME },
		{ type: "unknownKind", queryHash: "hash-bad-2", timestamp: BASE_TIME },
		"not an event at all",
	]);

	vi.resetModules();
	analytics = await import("./analytics");

	const events = await analytics.getRecentEvents();

	expect(events).toHaveLength(1);
	expect(events[0]?.queryHash).toBe("hash-good");
});

test("a stored value that is not an array is ignored rather than thrown on", async () => {
	stored.set(EVENTS_STORAGE_KEY, "corrupted");

	vi.resetModules();
	analytics = await import("./analytics");

	expect(await analytics.getRecentEvents()).toEqual([]);
});

// SECURITY: the disk-facing half of the hashing decision. What survives a browser restart is
// hashes and numbers, never anything readable.
test("nothing readable reaches storage", async () => {
	const query = "how do I cancel my subscription";

	analytics.recordSearch(analytics.anonymizeQuery(query), 3);
	await flushPersist();

	expect(JSON.stringify(storedEvents())).not.toContain(query);
});

// A storage read that fails must not disable the buffer for the rest of the worker's life.
test("a failed hydrate retries on the next call", async () => {
	stored.set(EVENTS_STORAGE_KEY, [
		{
			type: "search",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			resultCount: 3,
		},
	]);

	const read = vi.spyOn(chrome.storage.local, "get");
	read.mockRejectedValueOnce(new Error("storage unavailable"));

	await expect(analytics.getRecentEvents()).rejects.toThrow();

	read.mockRestore();

	expect(await analytics.getRecentEvents()).toHaveLength(1);
});
