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

// The whole search flow: the chat's stored embeddings in, the results the panel renders out.

// Errors propagate to the message router, which renders them; no result is not an error.

// A candidate mid-pipeline — the record still on its current score, since rerank needs the full
// text a SearchResult has already cut.
export type ScoredChunk = { record: EmbeddingRecord; score: number };

// Scores every candidate against the query vector, unfiltered and unsorted.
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

// The first-stage cut, and the cost ceiling on rerank: what survives is what that call pays for.
export function applyThresholdAndTopK(scored: ScoredChunk[]): ScoredChunk[] {
	return scored
		.filter((result) => result.score >= SIMILARITY_THRESHOLD)
		.sort((a, b) => b.score - a.score)
		.slice(0, SEARCH_TOP_K);
}

// Collapses chunks sharing a messageId to the best-scoring one, keeping the order they arrived in.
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

export function buildPreview(record: EmbeddingRecord): string {
	return record.text.slice(0, PREVIEW_MAX_CHARS);
}

// The only place a SearchResult is built — contextPrefix cut from its end, the part running into
// the message.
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

// One search, query to ranked results — both empty returns sit above the paid call they would
// otherwise waste.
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
