import { ANALYTICS_MAX_EVENTS } from "../shared/constants";
import { computeHash } from "../shared/hash";
import { log } from "../shared/logger";
import type { AnalyticsEvent } from "../shared/types";

// The search-quality signals behind the options dashboard: what was searched, what got clicked, and
// how the scores were distributed. Answers "is this actually finding things" without keeping
// anything readable.
// SECURITY: an event carries a query hash and numbers, never query text, message text, or a chat
// ID. This module has no network at all — v1 sends nothing off-device. It does persist, to its own
// chrome.storage.local key and never chrome.storage.sync, so what reaches disk is hashes and
// numbers; that is the whole reason anonymizeQuery runs before anything is recorded.

// The working copy. An MV3 worker is killed after ~30s idle, so this alone would reset the
// dashboard several times an hour; chrome.storage.local under EVENTS_STORAGE_KEY is the durable
// mirror, and every write is a whole-buffer snapshot so a lost write cannot lose an update.
const events: AnalyticsEvent[] = [];

const EVENTS_STORAGE_KEY = "analyticsEvents";

// Memoized so the load happens once per worker no matter which path arrives first.
let hydration: Promise<void> | null = null;

// True only for a stored value that is a complete event of a known kind. Storage is a trust
// boundary: a buffer written by an older version can hold shapes this build no longer understands,
// and one bad row must not poison every metric computed from the rest.
function isAnalyticsEvent(value: unknown): value is AnalyticsEvent {
	if (typeof value !== "object" || value === null) return false;

	const event: Record<string, unknown> = { ...value };

	if (typeof event.queryHash !== "string") return false;
	if (typeof event.timestamp !== "number") return false;

	switch (event.type) {
		case "search":
			return typeof event.resultCount === "number";
		case "click":
			return typeof event.position === "number";
		case "dwell":
			return typeof event.position === "number" && typeof event.ms === "number";
		case "refinement":
			return typeof event.refinementScore === "number";
		case "resultQuality":
			return (
				typeof event.topScore === "number" &&
				typeof event.scoreSpread === "number"
			);
		default:
			return false;
	}
}

// Loads the stored buffer into memory, once per worker. Stored events are older than anything
// recorded since this worker woke, so they go in front; invalid ones are dropped rather than
// thrown on, the same way database.ts drops records written at a stale embedding dimension.
async function hydrate(): Promise<void> {
	hydration ??= (async () => {
		const stored = (await chrome.storage.local.get(EVENTS_STORAGE_KEY))[
			EVENTS_STORAGE_KEY
		];

		if (!Array.isArray(stored)) return;

		events.unshift(...stored.filter(isAnalyticsEvent));
		pruneOldEvents();
	})();

	await hydration;
}

// Mirrors the whole buffer to storage. Hydration has to finish first: on a fresh worker the first
// recorded event would otherwise snapshot a one-event buffer over everything already stored.
async function persist(): Promise<void> {
	await hydrate();
	await chrome.storage.local.set({ [EVENTS_STORAGE_KEY]: events });
}

// Fire-and-forget from the five record* functions, which stay synchronous. The catch is what keeps
// a storage failure from becoming an unhandled rejection that bypasses every error boundary —
// analytics is a side signal, so a failed write is logged, never surfaced to the user.
function persistInBackground(): void {
	persist().catch((error: unknown) => {
		log("warn", "analytics buffer failed to persist", {
			errorName: error instanceof Error ? error.name : "unknown",
		});
	});
}

// The stable per-query key every event is filed under, which is what lets a search and its later
// click be correlated without keeping what the user typed. Wraps shared/hash.computeHash — hashing
// lives there, and a second implementation here would drift into different keys for one query.
export function anonymizeQuery(query: string): string {
	return computeHash(query);
}

// Records that a search ran and how many results came back. One per Enter press, whether or not
// anything was found, which makes it the denominator of every rate on the dashboard.
export function recordSearch(queryHash: string, resultCount: number): void {
	events.push({
		type: "search",
		queryHash,
		timestamp: Date.now(),
		resultCount,
	});
	pruneOldEvents();
	persistInBackground();
}

// Records which result the user opened, by rank. Clicks are v1's only relevance signal, so this is
// what makes computeMRR more than a formula over zeros.
// ASSUMPTION: position is a 0-based rank, 0 being the top result, matching the index of the card in
// the rendered list. It is not SearchResult.position, which is where a message sits in the chat.
export function recordClick(queryHash: string, position: number): void {
	events.push({ type: "click", queryHash, timestamp: Date.now(), position });
	pruneOldEvents();
	persistInBackground();
}

// Records how long a clicked result held the user before they moved on. A click that bounces in
// under a second and one that ends the search look identical without this.
export function recordDwellTime(
	queryHash: string,
	position: number,
	ms: number,
): void {
	events.push({
		type: "dwell",
		queryHash,
		timestamp: Date.now(),
		position,
		ms,
	});
	pruneOldEvents();
	persistInBackground();
}

// Records that the user immediately rephrased and searched again — the clearest dissatisfaction
// signal available locally. Only the derived score is kept; the two queries that produced it are
// not, which is the whole reason it arrives pre-scored rather than as text.
export function recordRefinement(
	queryHash: string,
	refinementScore: number,
): void {
	events.push({
		type: "refinement",
		queryHash,
		timestamp: Date.now(),
		refinementScore,
	});
	pruneOldEvents();
	persistInBackground();
}

// Records the shape of the rerank scores for one search: the top score and its gap to the median.
// Content-free and available on every search, so it flags a bad result set even when the user
// clicks nothing at all — a flat, low distribution means the chat had no good answer.
export function recordResultQuality(
	queryHash: string,
	topScore: number,
	scoreSpread: number,
): void {
	events.push({
		type: "resultQuality",
		queryHash,
		timestamp: Date.now(),
		topScore,
		scoreSpread,
	});
	pruneOldEvents();
	persistInBackground();
}

// Drops the oldest events once the buffer passes ANALYTICS_MAX_EVENTS, bounding what a long-lived
// worker can accumulate. Called from each record* rather than a timer, since an MV3 worker is
// killed after ~30s idle and takes any interval with it.
export function pruneOldEvents(): void {
	if (events.length > ANALYTICS_MAX_EVENTS) {
		events.splice(0, events.length - ANALYTICS_MAX_EVENTS);
	}
}

// Every event still buffered, oldest first — the dashboard renders dwell, refinement, and score
// distributions straight from this. Hydrates first, since the options page's request is often what
// woke the worker. A copy, so a caller cannot reorder or empty the buffer the metrics come from.
export async function getRecentEvents(): Promise<AnalyticsEvent[]> {
	await hydrate();
	return [...events];
}

// Mean Reciprocal Rank over the buffered searches: each search scores 1/(rank+1) of the best result
// its user clicked, or 0 when nobody clicked, averaged over every search. The one number for "are
// the good results at the top" — 1.0 means the first result was always the one opened, 0.5 the
// second. Returns 0 for an empty buffer, which is also what "searched but never clicked" scores, so
// the dashboard needs the search count beside it to tell those two apart.
export async function computeMRR(): Promise<number> {
	await hydrate();

	const bestClickedRank = new Map<string, number>();

	for (const event of events) {
		if (event.type !== "click") continue;

		const best = bestClickedRank.get(event.queryHash);

		if (best === undefined || event.position < best) {
			bestClickedRank.set(event.queryHash, event.position);
		}
	}

	let searchCount = 0;
	let reciprocalRankTotal = 0;

	for (const event of events) {
		if (event.type !== "search") continue;

		searchCount++;

		const rank = bestClickedRank.get(event.queryHash);

		if (rank !== undefined) reciprocalRankTotal += 1 / (rank + 1);
	}

	return searchCount === 0 ? 0 : reciprocalRankTotal / searchCount;
}

// The dashboard's summary line: how many searches ran, how often one led to a click, and the MRR
// across the same buffer. Everything finer-grained than this the dashboard reads from
// getRecentEvents, so this stays the three numbers that answer "is it working".
export async function aggregateMetrics(): Promise<{
	searchCount: number;
	clickThroughRate: number;
	mrr: number;
}> {
	await hydrate();

	const searches = events.filter((event) => event.type === "search");
	const clickedQueries = new Set(
		events
			.filter((event) => event.type === "click")
			.map((event) => event.queryHash),
	);
	const searchesWithClick = searches.filter((search) =>
		clickedQueries.has(search.queryHash),
	).length;

	return {
		searchCount: searches.length,
		clickThroughRate:
			searches.length === 0 ? 0 : searchesWithClick / searches.length,
		mrr: await computeMRR(),
	};
}
