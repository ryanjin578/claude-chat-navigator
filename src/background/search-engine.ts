import {
	PREVIEW_MAX_CHARS,
	RERANK_TOP_K,
	SEARCH_TOP_K,
	SIMILARITY_THRESHOLD,
} from "../shared/constants";
import type {
	EmbeddingRecord,
	RerankResult,
	SearchResult,
} from "../shared/types";
import { getEmbeddingsForChat } from "./database";
import * as queryCache from "./query-cache";
import { cosineSimilarity } from "./similarity";
import { embedQuery, rerank } from "./voyage-client";

// The whole search flow: the chat's stored embeddings in, the results the panel renders out. Each
// function below is one stage of that pipeline, and executeSearch is the only caller of any of them.

// Errors propagate. A failed embed or rerank throws past this file to the message router, which is
// the boundary that turns it into a user-facing error state; no result is not an error.

// Rerank scores contextPrefix + text — the same string that was embedded, never the cut preview.

// A candidate mid-pipeline: the record still attached to its current score. SearchResult cannot
// serve here — it carries a truncated preview, and the rerank stage needs the chunk's full text.
export type ScoredChunk = { record: EmbeddingRecord; score: number };

// Scores every candidate against the query vector. Unfiltered and unsorted — the raw ranking input
// that applyThresholdAndTopK then cuts down.
export function computeSimilarities(
	queryVector: Float32Array,
	candidates: EmbeddingRecord[],
): ScoredChunk[] {
	const scored: ScoredChunk[] = [];

	for (const candidate of candidates) {
		scored.push({
			record: candidate,
			score: cosineSimilarity(candidate.vector, queryVector),
		});
	}

	return scored;
}

// The first-stage cut: drops anything scoring below SIMILARITY_THRESHOLD, orders by score
// descending, keeps at most SEARCH_TOP_K. What survives is exactly what the rerank call pays for,
// so the cap is a cost ceiling as much as a quality one.
export function applyThresholdAndTopK(scored: ScoredChunk[]): ScoredChunk[] {
	return scored
		.filter((result) => result.score >= SIMILARITY_THRESHOLD)
		.sort((a, b) => b.score - a.score)
		.slice(0, SEARCH_TOP_K);
}

// Collapses chunks sharing a messageId to the best-scoring one, so an answer split into three
// pieces is one result rather than three. Keeps the order results arrived in, which after the
// rerank is rank order.
export function deduplicateChunks(results: ScoredChunk[]): ScoredChunk[] {
	const messageChunks = new Map<string, ScoredChunk>();

	for (const result of results) {
		const messageId = result.record.messageId;
		const scoredMessage = messageChunks.get(messageId);

		if (scoredMessage === undefined || result.score > scoredMessage.score) {
			messageChunks.set(messageId, result);
		}
	}

	return Array.from(messageChunks.values());
}

// The message's own words cut to PREVIEW_MAX_CHARS, never the borrowed context sitting in
// contextPrefix. Bounded here rather than at render time because this string crosses to the content
// script on every result.
export function buildPreview(record: EmbeddingRecord): string {
	return record.text.slice(0, PREVIEW_MAX_CHARS);
}

// Turns scored chunks into the SearchResults the panel renders: the chunk's own words as preview,
// the tail of its contextPrefix as the muted lead-in the card shows above them, and role, timestamp
// and position copied off the record. The context is cut from its end because that is the part
// running into the message. The only place a SearchResult is built.
export function enrichResults(results: ScoredChunk[]): SearchResult[] {
	const searchResults: SearchResult[] = [];

	for (const result of results) {
		searchResults.push({
			messageId: result.record.messageId,
			preview: buildPreview(result.record),
			contextPreview: result.record.contextPrefix.slice(-PREVIEW_MAX_CHARS),
			score: result.score,
			role: result.record.role,
			timestamp: result.record.timestamp,
			position: result.record.position,
		});
	}

	return searchResults;
}

// One search, query to ranked results: the chat's embeddings, the query embedded through the cache,
// cosine ranking cut to SEARCH_TOP_K, rerank, chunk collapse, top RERANK_TOP_K enriched. Returns []
// both for a chat with nothing indexed and for a query nothing clears the threshold on — each
// checked before the paid call it would otherwise make on an empty set.
export async function executeSearch(
	query: string,
	chatId: string,
): Promise<SearchResult[]> {
	const embeddings: EmbeddingRecord[] = await getEmbeddingsForChat(chatId); // chat embedding stored in db

	if (embeddings.length === 0) return [];

	const cachedQuery = queryCache.get(query); // prev searches in session
	let queryVector: Float32Array;

	if (cachedQuery !== null) {
		queryVector = cachedQuery;
	} else {
		queryVector = await embedQuery(query);
		queryCache.set(query, queryVector);
	}

	const scoredChunks: ScoredChunk[] = applyThresholdAndTopK(
		computeSimilarities(queryVector, embeddings),
	);

	if (scoredChunks.length === 0) return [];

	const rerankedResults: RerankResult[] = await rerank(
		query,
		scoredChunks.map(
			(scoredChunk) =>
				`${scoredChunk.record.contextPrefix}${scoredChunk.record.text}`,
		),
	);

	const rerankedChunks: ScoredChunk[] = [];

	for (const rerankedResult of rerankedResults) {
		const scoredChunk = scoredChunks[rerankedResult.index];

		if (scoredChunk === undefined) continue;

		rerankedChunks.push({
			record: scoredChunk.record,
			score: rerankedResult.score,
		});
	}

	return enrichResults(
		deduplicateChunks(rerankedChunks).slice(0, RERANK_TOP_K),
	);
}
