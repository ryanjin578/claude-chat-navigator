import { ANALYTICS_MAX_EVENTS } from "../shared/constants";
import { computeHash } from "../shared/hash";
import { log } from "../shared/logger";
import type { AnalyticsEvent } from "../shared/types";

// Search-quality signals behind the options dashboard: what was searched, what got clicked, how the
// scores were distributed.
// SECURITY: an event is a query hash and numbers — never query text, message text, or a chat ID. No
// network here at all; v1 sends nothing off-device. Persists to its own chrome.storage.local key,
// never chrome.storage.sync, so only hashes and numbers reach disk.

// Working copy; chrome.storage.local under EVENTS_STORAGE_KEY is the durable mirror, since an MV3
// worker dies after ~30s idle.
const events: AnalyticsEvent[] = [];

const EVENTS_STORAGE_KEY = "analyticsEvents";

// Memoized so the load happens once per worker.
let hydration: Promise<void> | null = null;

// True only for a stored value that is a complete event of a known kind.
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

// Loads the stored buffer into memory, once per worker. The catch clears the memo so a failed read
// retries on the next call instead of rejecting every later one.
async function hydrate(): Promise<void> {
	hydration ??= (async () => {
		const stored = (await chrome.storage.local.get(EVENTS_STORAGE_KEY))[
			EVENTS_STORAGE_KEY
		];

		if (!Array.isArray(stored)) return;

		events.unshift(...stored.filter(isAnalyticsEvent));
		pruneOldEvents();
	})().catch((error: unknown) => {
		hydration = null;
		throw error;
	});

	await hydration;
}

// Mirrors the whole buffer to storage; hydrates first so a fresh worker cannot snapshot a one-event
// buffer over everything already stored.
async function persist(): Promise<void> {
	await hydrate();
	await chrome.storage.local.set({ [EVENTS_STORAGE_KEY]: events });
}

// Fire-and-forget from the record* functions, which stay synchronous; a failed write is logged,
// never surfaced to the user.
function persistInBackground(): void {
	persist().catch((error: unknown) => {
		log("warn", "analytics buffer failed to persist", {
			errorName: error instanceof Error ? error.name : "unknown",
		});
	});
}

// The stable per-query key every event is filed under, correlating a search with its later click
// without keeping what the user typed.
export function anonymizeQuery(query: string): string {
	return computeHash(query);
}

// Records that a search ran and how many results came back, one per Enter press.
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

// Records which result the user opened, by rank.
// ASSUMPTION: position is a 0-based rank, 0 the top result, matching the card's index in the
// rendered list. Not SearchResult.position, which is where a message sits in the chat.
export function recordClick(queryHash: string, position: number): void {
	events.push({ type: "click", queryHash, timestamp: Date.now(), position });
	pruneOldEvents();
	persistInBackground();
}

// Records how long a clicked result held the user before they moved on.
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

// Records that the user immediately rephrased and searched again; only the derived score is kept,
// never the two queries behind it.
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

// Records the shape of the rerank scores for one search: top score and its gap to the median.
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

// Drops the oldest events once the buffer passes ANALYTICS_MAX_EVENTS.
export function pruneOldEvents(): void {
	if (events.length > ANALYTICS_MAX_EVENTS) {
		events.splice(0, events.length - ANALYTICS_MAX_EVENTS);
	}
}

// Every buffered event, oldest first, as a copy the caller cannot use to disturb the buffer.
export async function getRecentEvents(): Promise<AnalyticsEvent[]> {
	await hydrate();
	return [...events];
}

// Mean Reciprocal Rank over the buffered searches: each scores 1/(rank+1) of the best result its
// user clicked, 0 when nobody clicked, averaged over every search. Returns 0 for an empty buffer
// and for "searched, never clicked" alike, so the dashboard needs the search count beside it.
export async function computeMRR(): Promise<number> {
	await hydrate();

	const latestSearchByHash = new Map<string, number>();
	const bestRankBySearch = new Map<number, number>();
	let searchCount = 0;

	for (const event of events) {
		if (event.type === "search") {
			latestSearchByHash.set(event.queryHash, searchCount);
			searchCount++;
			continue;
		}

		if (event.type !== "click") continue;

		const search = latestSearchByHash.get(event.queryHash);

		if (search === undefined) continue;

		const best = bestRankBySearch.get(search);

		if (best === undefined || event.position < best) {
			bestRankBySearch.set(search, event.position);
		}
	}

	let reciprocalRankTotal = 0;

	for (const rank of bestRankBySearch.values()) {
		reciprocalRankTotal += 1 / (rank + 1);
	}

	return searchCount === 0 ? 0 : reciprocalRankTotal / searchCount;
}

// The dashboard's summary line: search count, click-through rate, and MRR over the same buffer.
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
