import "fake-indexeddb/auto";
import { beforeEach, expect, test, vi } from "vitest";
import {
	EMBEDDING_DIM,
	PREVIEW_MAX_CHARS,
	RERANK_TOP_K,
	SEARCH_TOP_K,
	SIMILARITY_THRESHOLD,
} from "../shared/constants";
import type { EmbeddingRecord, RerankResult } from "../shared/types";
import type { ScoredChunk } from "./search-engine";

// Voyage is mocked outright — the shape of the pipeline is what is under test, not the network. The
// database is real on fake-indexeddb, so the candidate set arrives the way search actually gets it.
// Modules are re-imported per test because query-cache holds a module-level map with no reset.

const voyage = vi.hoisted(() => ({
	embedQuery: vi.fn(),
	embedDocuments: vi.fn(),
	rerank: vi.fn(),
}));

vi.mock("./voyage-client", () => voyage);

let searchEngine: typeof import("./search-engine");
let database: typeof import("./database");

// A unit vector on the first axis. Every candidate below is built to dot with it to a chosen score,
// which is what makes the cosine ranking exactly predictable.
function queryVector(): Float32Array {
	const vector = new Float32Array(EMBEDDING_DIM);
	vector[0] = 1;
	return vector;
}

// A unit-length vector whose cosine against queryVector() is `score`.
function vectorScoring(score: number): Float32Array {
	const vector = new Float32Array(EMBEDDING_DIM);
	vector[0] = score;
	vector[1] = Math.sqrt(1 - score ** 2);
	return vector;
}

function record(overrides: Partial<EmbeddingRecord> = {}): EmbeddingRecord {
	return {
		id: "msg-1:0",
		chatId: "chat-1",
		messageId: "msg-1",
		chunkIndex: 0,
		text: "the quick brown fox",
		contextPrefix: "",
		vector: vectorScoring(0.9),
		role: "assistant",
		timestamp: 1_700_000_000_000,
		position: 4,
		contentHash: "hash-1",
		...overrides,
	};
}

function scored(messageId: string, score: number): ScoredChunk {
	return { record: record({ id: `${messageId}:0`, messageId }), score };
}

beforeEach(async () => {
	vi.resetModules();
	vi.clearAllMocks();

	database = await import("./database");
	searchEngine = await import("./search-engine");

	await database.init();
	await database.clearAll();

	voyage.embedQuery.mockResolvedValue(queryVector());
	voyage.rerank.mockImplementation(
		async (_query: string, candidates: string[]) =>
			candidates.map((_text, index) => ({ index, score: 1 - index / 100 })),
	);
});

test("computeSimilarities scores every candidate against the query", () => {
	const candidates = [
		record({ id: "msg-1:0", vector: vectorScoring(0.9) }),
		record({ id: "msg-2:0", vector: vectorScoring(0.2) }),
	];

	const results = searchEngine.computeSimilarities(queryVector(), candidates);

	expect(results).toHaveLength(2);
	expect(results[0]?.score).toBeCloseTo(0.9, 5);
	expect(results[1]?.score).toBeCloseTo(0.2, 5);
});

test("computeSimilarities keeps each record beside its score", () => {
	const candidates = [record()];

	const results = searchEngine.computeSimilarities(queryVector(), candidates);

	expect(results[0]?.record).toBe(candidates[0]);
});

// Filtering and ordering belong to applyThresholdAndTopK. A filter or a sort added here would pass
// every other test in this file and silently shrink what the rerank stage is offered.
test("computeSimilarities returns every candidate in the order given, unfiltered", () => {
	const candidates = [
		record({ id: "msg-1:0", vector: vectorScoring(0.1) }),
		record({ id: "msg-2:0", vector: vectorScoring(0.95) }),
		record({ id: "msg-3:0", vector: vectorScoring(0.4) }),
	];

	const results = searchEngine.computeSimilarities(queryVector(), candidates);

	expect(results.map((chunk) => chunk.record.id)).toEqual([
		"msg-1:0",
		"msg-2:0",
		"msg-3:0",
	]);
});

test("applyThresholdAndTopK drops candidates below the threshold", () => {
	const kept = searchEngine.applyThresholdAndTopK([
		scored("msg-1", 0.9),
		scored("msg-2", SIMILARITY_THRESHOLD - 0.01),
	]);

	expect(kept.map((chunk) => chunk.record.messageId)).toEqual(["msg-1"]);
});

// The threshold is inclusive. Nothing forces that either way — a test pins it so the boundary is a
// decision on record rather than whichever comparison got typed.
test("applyThresholdAndTopK keeps a candidate exactly at the threshold", () => {
	const kept = searchEngine.applyThresholdAndTopK([
		scored("msg-1", SIMILARITY_THRESHOLD),
	]);

	expect(kept).toHaveLength(1);
});

test("applyThresholdAndTopK orders by score, highest first", () => {
	const kept = searchEngine.applyThresholdAndTopK([
		scored("msg-1", 0.6),
		scored("msg-2", 0.95),
		scored("msg-3", 0.75),
	]);

	expect(kept.map((chunk) => chunk.record.messageId)).toEqual([
		"msg-2",
		"msg-3",
		"msg-1",
	]);
});

test("applyThresholdAndTopK keeps at most SEARCH_TOP_K candidates", () => {
	const kept = searchEngine.applyThresholdAndTopK(
		Array.from({ length: SEARCH_TOP_K + 8 }, (_, i) =>
			scored(`msg-${i}`, 0.9 - i / 1000),
		),
	);

	expect(kept).toHaveLength(SEARCH_TOP_K);
});

test("applyThresholdAndTopK returns nothing when nothing clears the threshold", () => {
	expect(searchEngine.applyThresholdAndTopK([scored("msg-1", 0.1)])).toEqual(
		[],
	);
});

// commit

test("deduplicateChunks collapses three chunks of one message into one result", () => {
	const chunks = searchEngine.deduplicateChunks([
		scored("msg-1", 0.9),
		scored("msg-1", 0.8),
		scored("msg-1", 0.7),
	]);

	expect(chunks).toHaveLength(1);
});

test("deduplicateChunks keeps the best-scoring chunk of a message", () => {
	const chunks = searchEngine.deduplicateChunks([
		scored("msg-1", 0.7),
		scored("msg-1", 0.95),
	]);

	expect(chunks[0]?.score).toBe(0.95);
});

test("deduplicateChunks leaves distinct messages in the order they arrived", () => {
	const chunks = searchEngine.deduplicateChunks([
		scored("msg-3", 0.9),
		scored("msg-1", 0.8),
		scored("msg-3", 0.7),
		scored("msg-2", 0.6),
	]);

	expect(chunks.map((chunk) => chunk.record.messageId)).toEqual([
		"msg-3",
		"msg-1",
		"msg-2",
	]);
});

// After the rerank the arrival order is rank order, so an equal-scoring later chunk must not
// displace the one that ranked higher. Loosening the comparison to >= reverses this and breaks
// nothing else.
test("deduplicateChunks keeps the earlier chunk when two score equally", () => {
	const first = { record: record({ id: "msg-1:0" }), score: 0.8 };
	const second = { record: record({ id: "msg-1:1" }), score: 0.8 };

	const chunks = searchEngine.deduplicateChunks([first, second]);

	expect(chunks[0]?.record.id).toBe("msg-1:0");
});

test("deduplicateChunks returns nothing for no candidates", () => {
	expect(searchEngine.deduplicateChunks([])).toEqual([]);
});

test("buildPreview cuts text to PREVIEW_MAX_CHARS", () => {
	const preview = searchEngine.buildPreview(
		record({ text: "x".repeat(PREVIEW_MAX_CHARS + 100) }),
	);

	expect(preview).toHaveLength(PREVIEW_MAX_CHARS);
});

test("buildPreview leaves text already inside the limit alone", () => {
	expect(searchEngine.buildPreview(record({ text: "short answer" }))).toBe(
		"short answer",
	);
});

// The cut lands wherever the character budget runs out, mid-word included, and adds no ellipsis.
// Both are choices the length test above cannot see — its input is one repeated character.
test("buildPreview cuts mid-word and marks nothing", () => {
	const text = `${"cancel ".repeat(40)}tail`;

	const preview = searchEngine.buildPreview(record({ text }));

	expect(preview).toBe(text.slice(0, PREVIEW_MAX_CHARS));
	expect(preview.endsWith("ca")).toBe(true);
});

// Pins current behaviour, not desired behaviour: slicing counts UTF-16 code units, so an emoji
// straddling the limit is halved and the panel renders a replacement glyph. Flip this test if the
// cut moves to grapheme boundaries.
test("buildPreview splits a character straddling the limit", () => {
	const text = `${"a".repeat(PREVIEW_MAX_CHARS - 1)}😀 tail`;

	const preview = searchEngine.buildPreview(record({ text }));

	expect(preview).toHaveLength(PREVIEW_MAX_CHARS);
	expect(preview.endsWith("😀")).toBe(false);
	expect(preview.charCodeAt(PREVIEW_MAX_CHARS - 1)).toBe("😀".charCodeAt(0));
});

test("enrichResults carries every field the panel renders", () => {
	const results = searchEngine.enrichResults([
		{
			record: record({
				text: "the quick brown fox",
				role: "user",
				timestamp: 1_700_000_000_123,
				position: 7,
			}),
			score: 0.83,
		},
	]);

	expect(results[0]).toEqual({
		messageId: "msg-1",
		preview: "the quick brown fox",
		contextPreview: "",
		score: 0.83,
		role: "user",
		timestamp: 1_700_000_000_123,
		position: 7,
	});
});

// The whole point of splitting text from contextPrefix: a bundled short message must show its own
// words on a card bearing its own name, not the predecessor's text it was embedded with.
test("a preview shows the message's own words, not its borrowed context", () => {
	const results = searchEngine.enrichResults([
		{
			record: record({
				role: "user",
				text: "yes, do that",
				contextPrefix: "You can cancel from Settings. ",
			}),
			score: 0.83,
		},
	]);

	expect(results[0]?.preview).toBe("yes, do that");
	expect(results[0]?.contextPreview).toContain("cancel from Settings");
});

// The end of the context is what runs into the message, so that is the end kept when it overflows.
test("a long context is cut from its end", () => {
	const contextPrefix = `opening-marker ${"x".repeat(PREVIEW_MAX_CHARS)} closing-marker`;

	const results = searchEngine.enrichResults([
		{ record: record({ contextPrefix }), score: 0.83 },
	]);

	expect(results[0]?.contextPreview).toHaveLength(PREVIEW_MAX_CHARS);
	expect(results[0]?.contextPreview).toContain("closing-marker");
	expect(results[0]?.contextPreview).not.toContain("opening-marker");
});

// Reading record.text straight into preview instead of calling buildPreview passes every other
// enrichResults test, because they all use text well inside the limit.
test("a preview reaching the panel is bounded", () => {
	const results = searchEngine.enrichResults([
		{
			record: record({ text: "x".repeat(PREVIEW_MAX_CHARS + 100) }),
			score: 0.83,
		},
	]);

	expect(results[0]?.preview).toHaveLength(PREVIEW_MAX_CHARS);
});

// After the rerank the arrival order is rank order, and this is the last stage that could disturb
// it. Every other test here passes a single chunk, so a reversal would go unseen.
test("enrichResults keeps the order the chunks arrived in", () => {
	const results = searchEngine.enrichResults([
		scored("msg-3", 0.9),
		scored("msg-1", 0.8),
		scored("msg-2", 0.7),
	]);

	expect(results.map((result) => result.messageId)).toEqual([
		"msg-3",
		"msg-1",
		"msg-2",
	]);
});

// executeSearch returns this straight to the panel when nothing clears the threshold.
test("enrichResults returns nothing for no chunks", () => {
	expect(searchEngine.enrichResults([])).toEqual([]);
});

// commit

test("a chat with nothing indexed returns no results and calls no Voyage endpoint", async () => {
	const results = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(results).toEqual([]);
	expect(voyage.embedQuery).not.toHaveBeenCalled();
	expect(voyage.rerank).not.toHaveBeenCalled();
});

// The query/document asymmetry, end to end: a query embedded as a document degrades every search
// silently rather than failing, so the wrong call being absent is the assertion that matters.
test("the query goes through embedQuery and never embedDocuments", async () => {
	await database.storeEmbeddings([record()]);

	await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(voyage.embedQuery).toHaveBeenCalledWith("how do I cancel");
	expect(voyage.embedDocuments).not.toHaveBeenCalled();
});

test("repeating a query embeds it once but searches twice", async () => {
	await database.storeEmbeddings([record()]);

	await searchEngine.executeSearch("how do I cancel", "chat-1");
	await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(voyage.embedQuery).toHaveBeenCalledTimes(1);
	expect(voyage.rerank).toHaveBeenCalledTimes(2);
});

// Counting the calls above proves only that the second search skipped embedQuery, not that it
// scored against the vector the first one cached.
test("a cached query scores the same as the query that filled the cache", async () => {
	await database.storeEmbeddings([
		record({ id: "msg-1:0", messageId: "msg-1", vector: vectorScoring(0.9) }),
		record({ id: "msg-2:0", messageId: "msg-2", vector: vectorScoring(0.7) }),
	]);

	const first = await searchEngine.executeSearch("how do I cancel", "chat-1");
	const second = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(second).toEqual(first);
	expect(second).not.toEqual([]);
});

test("a message chunked into three yields exactly one result", async () => {
	await database.storeEmbeddings([
		record({ id: "msg-1:0", chunkIndex: 0, vector: vectorScoring(0.9) }),
		record({ id: "msg-1:1", chunkIndex: 1, vector: vectorScoring(0.8) }),
		record({ id: "msg-1:2", chunkIndex: 2, vector: vectorScoring(0.7) }),
	]);

	const results = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(results).toHaveLength(1);
	expect(results[0]?.messageId).toBe("msg-1");
	// Collapsing before the rerank would send one candidate here and still yield one result, so the
	// single result above does not pin the order of the two stages on its own.
	expect(voyage.rerank.mock.calls[0]?.[1]).toHaveLength(3);
});

test("nothing clearing the threshold means no rerank call and no results", async () => {
	await database.storeEmbeddings([record({ vector: vectorScoring(0.1) })]);

	const results = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(results).toEqual([]);
	expect(voyage.rerank).not.toHaveBeenCalled();
});

// Rerank is the whole point of the second stage: if cosine order survived it, the paid call bought
// nothing.
test("results come back in rerank order, not cosine order", async () => {
	await database.storeEmbeddings([
		record({ id: "msg-1:0", messageId: "msg-1", vector: vectorScoring(0.95) }),
		record({ id: "msg-2:0", messageId: "msg-2", vector: vectorScoring(0.85) }),
		record({ id: "msg-3:0", messageId: "msg-3", vector: vectorScoring(0.75) }),
	]);
	voyage.rerank.mockResolvedValue([
		{ index: 2, score: 0.99 },
		{ index: 0, score: 0.5 },
		{ index: 1, score: 0.1 },
	] satisfies RerankResult[]);

	const results = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(results.map((result) => result.messageId)).toEqual([
		"msg-3",
		"msg-1",
		"msg-2",
	]);
});

test("a result's score is the rerank score, not the cosine score", async () => {
	await database.storeEmbeddings([record({ vector: vectorScoring(0.9) })]);
	voyage.rerank.mockResolvedValue([
		{ index: 0, score: 0.42 },
	] satisfies RerankResult[]);

	const results = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(results[0]?.score).toBe(0.42);
});

// Rerank has to see the string that was embedded — context included, nothing truncated — or it
// scores a different document than the one the cosine stage surfaced.
test("rerank scores contextPrefix and text together, not the preview", async () => {
	const text = "x".repeat(PREVIEW_MAX_CHARS + 50);
	const contextPrefix = "User asked how do I cancel Claude responded: ";
	await database.storeEmbeddings([record({ text, contextPrefix })]);

	await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(voyage.rerank).toHaveBeenCalledWith("how do I cancel", [
		contextPrefix + text,
	]);
});

// Voyage is free to rank fewer candidates than it was sent. Only what came back is ordered, so
// only what came back can be returned — the unranked candidate is dropped, not appended.
test("a candidate the rerank left out does not reach the panel", async () => {
	await database.storeEmbeddings([
		record({ id: "msg-1:0", messageId: "msg-1", vector: vectorScoring(0.9) }),
		record({ id: "msg-2:0", messageId: "msg-2", vector: vectorScoring(0.8) }),
	]);
	voyage.rerank.mockResolvedValue([
		{ index: 1, score: 0.99 },
	] satisfies RerankResult[]);

	const results = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(results.map((result) => result.messageId)).toEqual(["msg-2"]);
});

test("only the open chat's embeddings are searched", async () => {
	await database.storeEmbeddings([
		record({ id: "msg-1:0", chatId: "chat-1", messageId: "msg-1" }),
		record({ id: "msg-9:0", chatId: "chat-2", messageId: "msg-9" }),
	]);

	const results = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(results.map((result) => result.messageId)).toEqual(["msg-1"]);
});

// The two-stage contract in one test: at most SEARCH_TOP_K candidates are ever paid to be reranked,
// and at most RERANK_TOP_K reach the panel.
test("at most SEARCH_TOP_K candidates are reranked and RERANK_TOP_K returned", async () => {
	await database.storeEmbeddings(
		Array.from({ length: SEARCH_TOP_K + 5 }, (_, i) =>
			record({
				id: `msg-${i}:0`,
				messageId: `msg-${i}`,
				vector: vectorScoring(0.9 - i / 1000),
			}),
		),
	);

	const results = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(voyage.rerank.mock.calls[0]?.[1]).toHaveLength(SEARCH_TOP_K);
	expect(results).toHaveLength(RERANK_TOP_K);
});

// The chunk collapse runs on the whole reranked list, not on the ten that would survive the cut.
// Cutting first spends slots on chunks that are about to merge and hands the panel eight results.
test("a chunked message in the top ten does not cost the panel results", async () => {
	await database.storeEmbeddings([
		record({
			id: "msg-dup:0",
			messageId: "msg-dup",
			chunkIndex: 0,
			vector: vectorScoring(0.99),
		}),
		record({
			id: "msg-dup:1",
			messageId: "msg-dup",
			chunkIndex: 1,
			vector: vectorScoring(0.98),
		}),
		record({
			id: "msg-dup:2",
			messageId: "msg-dup",
			chunkIndex: 2,
			vector: vectorScoring(0.97),
		}),
		...Array.from({ length: SEARCH_TOP_K }, (_, i) =>
			record({
				id: `msg-${i}:0`,
				messageId: `msg-${i}`,
				vector: vectorScoring(0.9 - i / 1000),
			}),
		),
	]);

	const results = await searchEngine.executeSearch("how do I cancel", "chat-1");

	expect(results).toHaveLength(RERANK_TOP_K);
	expect(new Set(results.map((result) => result.messageId)).size).toBe(
		RERANK_TOP_K,
	);
});

// No try/catch here on purpose — the message router is the one boundary that turns a failure into a
// user-facing error. A catch added inside this file would disguise a Voyage outage as "no results".
test("a failed query embedding reaches the caller as a rejection", async () => {
	await database.storeEmbeddings([record()]);
	voyage.embedQuery.mockRejectedValue(new Error("voyage unreachable"));

	await expect(
		searchEngine.executeSearch("how do I cancel", "chat-1"),
	).rejects.toThrow("voyage unreachable");
});
