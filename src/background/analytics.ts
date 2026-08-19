import { ANALYTICS_MAX_EVENTS } from "../shared/constants";
import { computeHash } from "../shared/hash";
import type { AnalyticsEvent } from "../shared/types";

// The search-quality signals behind the options dashboard: what was searched, what got clicked, and
// how the scores were distributed. Answers "is this actually finding things" without keeping
// anything readable.
// SECURITY: an event carries a query hash and numbers, never query text, message text, or a chat
// ID. This module has no network and no storage — v1 sends nothing off-device, and nothing here is
// written to disk.

// The worker's lifetime is the retention window: MV3 kills the service worker after ~30s idle and
// this buffer goes with it, so the dashboard reports the current worker's activity only.
const events: AnalyticsEvent[] = [];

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
}

// Records which result the user opened, by rank. Clicks are v1's only relevance signal, so this is
// what makes computeMRR more than a formula over zeros.
// ASSUMPTION: position is a 0-based rank, 0 being the top result, matching the index of the card in
// the rendered list. It is not SearchResult.position, which is where a message sits in the chat.
export function recordClick(queryHash: string, position: number): void {
	events.push({ type: "click", queryHash, timestamp: Date.now(), position });
	pruneOldEvents();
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
// distributions straight from this. A copy, so a caller cannot reorder or empty the buffer that the
// metrics are computed from.
export function getRecentEvents(): AnalyticsEvent[] {
	return [...events];
}

// Mean Reciprocal Rank over the buffered searches: each search scores 1/(rank+1) of the best result
// its user clicked, or 0 when nobody clicked, averaged over every search. The one number for "are
// the good results at the top" — 1.0 means the first result was always the one opened, 0.5 the
// second. Returns 0 for an empty buffer, which is also what "searched but never clicked" scores, so
// the dashboard needs the search count beside it to tell those two apart.
export function computeMRR(): number {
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
export function aggregateMetrics(): {
	searchCount: number;
	clickThroughRate: number;
	mrr: number;
} {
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
		mrr: computeMRR(),
	};
}
