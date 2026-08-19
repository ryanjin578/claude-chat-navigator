import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ANALYTICS_MAX_EVENTS } from "../shared/constants";
import { computeHash } from "../shared/hash";

// The buffer is module-level state with no reset in the inventory, so each test re-imports the
// module for an empty one rather than sharing it across the file.

let analytics: typeof import("./analytics");

const BASE_TIME = 1_700_000_000_000;

beforeEach(async () => {
	vi.resetModules();
	analytics = await import("./analytics");
	vi.useFakeTimers();
	vi.setSystemTime(BASE_TIME);
});

afterEach(() => {
	vi.useRealTimers();
});

test("anonymizeQuery is the shared hash, not a second implementation", () => {
	expect(analytics.anonymizeQuery("how do I cancel")).toBe(
		computeHash("how do I cancel"),
	);
});

test("getRecentEvents is empty before anything is recorded", () => {
	expect(analytics.getRecentEvents()).toEqual([]);
});

test("recordSearch stores the hash, the result count, and when it happened", () => {
	analytics.recordSearch("hash-1", 7);

	expect(analytics.getRecentEvents()).toEqual([
		{
			type: "search",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			resultCount: 7,
		},
	]);
});

test("recordClick stores the rank that was clicked", () => {
	analytics.recordClick("hash-1", 2);

	expect(analytics.getRecentEvents()).toEqual([
		{ type: "click", queryHash: "hash-1", timestamp: BASE_TIME, position: 2 },
	]);
});

test("recordDwellTime stores the rank and how long it held the user", () => {
	analytics.recordDwellTime("hash-1", 0, 4_500);

	expect(analytics.getRecentEvents()).toEqual([
		{
			type: "dwell",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			position: 0,
			ms: 4_500,
		},
	]);
});

test("recordRefinement stores the derived score and nothing else", () => {
	analytics.recordRefinement("hash-1", 0.8);

	expect(analytics.getRecentEvents()).toEqual([
		{
			type: "refinement",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			refinementScore: 0.8,
		},
	]);
});

test("recordResultQuality stores the top score and its spread", () => {
	analytics.recordResultQuality("hash-1", 0.91, 0.34);

	expect(analytics.getRecentEvents()).toEqual([
		{
			type: "resultQuality",
			queryHash: "hash-1",
			timestamp: BASE_TIME,
			topScore: 0.91,
			scoreSpread: 0.34,
		},
	]);
});

test("events are kept in the order they were recorded", () => {
	analytics.recordSearch("hash-1", 3);
	vi.setSystemTime(BASE_TIME + 1_000);
	analytics.recordClick("hash-1", 0);

	expect(analytics.getRecentEvents().map((event) => event.type)).toEqual([
		"search",
		"click",
	]);
});

// SECURITY: the property the whole hashing decision exists to hold. Nothing readable is buffered.
test("no event carries the query text it came from", () => {
	const query = "how do I cancel my subscription";

	analytics.recordSearch(analytics.anonymizeQuery(query), 3);
	analytics.recordRefinement(analytics.anonymizeQuery(query), 0.8);

	expect(JSON.stringify(analytics.getRecentEvents())).not.toContain(query);
});

test("getRecentEvents hands back a copy, not the live buffer", () => {
	analytics.recordSearch("hash-1", 3);

	analytics.getRecentEvents().length = 0;

	expect(analytics.getRecentEvents()).toHaveLength(1);
});

// The bound is what stops a worker that survives a long session from growing without limit.
test("the buffer never grows past ANALYTICS_MAX_EVENTS", () => {
	for (let i = 0; i < ANALYTICS_MAX_EVENTS + 10; i++) {
		analytics.recordSearch(`hash-${i}`, 1);
	}

	expect(analytics.getRecentEvents()).toHaveLength(ANALYTICS_MAX_EVENTS);
});

test("pruning drops the oldest events and keeps the newest", () => {
	for (let i = 0; i < ANALYTICS_MAX_EVENTS + 1; i++) {
		analytics.recordSearch(`hash-${i}`, 1);
	}

	const hashes = analytics.getRecentEvents().map((event) => event.queryHash);

	expect(hashes).not.toContain("hash-0");
	expect(hashes).toContain(`hash-${ANALYTICS_MAX_EVENTS}`);
});

test("computeMRR is 0 before anything has been searched", () => {
	expect(analytics.computeMRR()).toBe(0);
});

test("a click on the top result scores a full 1", () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 0);

	expect(analytics.computeMRR()).toBe(1);
});

// The reciprocal is what makes rank 2 worth half of rank 1 rather than a linear step down.
test("a click on the second result scores a half", () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 1);

	expect(analytics.computeMRR()).toBe(0.5);
});

test("a search nobody clicked scores 0 and still counts in the average", () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 0);
	analytics.recordSearch("hash-2", 5);

	expect(analytics.computeMRR()).toBe(0.5);
});

// Two clicks on one search means the user found the good result at the better of the two ranks.
test("computeMRR takes the best rank when a search was clicked more than once", () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 3);
	analytics.recordClick("hash-1", 1);

	expect(analytics.computeMRR()).toBe(0.5);
});

test("clicks are attributed to their own query, not a neighbouring one", () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordSearch("hash-2", 5);
	analytics.recordClick("hash-2", 0);

	expect(analytics.computeMRR()).toBe(0.5);
});

test("aggregateMetrics reports the search count, click-through rate, and MRR", () => {
	analytics.recordSearch("hash-1", 5);
	analytics.recordClick("hash-1", 1);
	analytics.recordSearch("hash-2", 5);

	expect(analytics.aggregateMetrics()).toEqual({
		searchCount: 2,
		clickThroughRate: 0.5,
		mrr: 0.25,
	});
});

test("aggregateMetrics reports zeroes rather than NaN on an empty buffer", () => {
	expect(analytics.aggregateMetrics()).toEqual({
		searchCount: 0,
		clickThroughRate: 0,
		mrr: 0,
	});
});
