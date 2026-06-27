export type MessageRole = "user" | "assistant";

export interface Message {
	id: string;
	chatId: string;
	role: MessageRole;
	text: string;
	timestamp: number;
	position: number;
	contentHash: string;
}

export interface MessageChunk {
	messageId: string;
	chatId: string;
	chunkIndex: number;
	text: string;
	role: MessageRole;
	timestamp: number;
	position: number;
	contentHash: string;
}

export interface EmbeddingRecord {
	id: string;
	chatId: string;
	messageId: string;
	chunkIndex: number;
	text: string;
	vector: Float32Array;
	role: MessageRole;
	timestamp: number;
	position: number;
	contentHash: string;
}

export interface SearchResult {
	messageId: string;
	preview: string;
	score: number;
	role: MessageRole;
	timestamp: number;
	position: number;
}

export interface SearchQuery {
	text: string;
	chatId: string;
}

export interface Settings {
	enabled: boolean;
}

export type AnalyticsEvent = { queryHash: string; timestamp: number } & (
	| { type: "search"; resultCount: number }
	| { type: "click"; position: number }
	| { type: "dwell"; position: number; ms: number }
	| { type: "refinement"; refinementScore: number }
	| { type: "resultQuality"; topScore: number; scoreSpread: number }
);

export interface ChatMetadata {
	chatId: string;
	lastIndexedAt: number;
}

export interface VoyageEmbeddingResponse {
	object: "list";
	data: Array<{ embedding: number[]; index: number }>;
	model: string;
	usage: { total_tokens: number };
}

export interface VoyageRerankResponse {
	object: "list";
	results: Array<{ index: number; relevance_score: number; document?: string }>;
	model: string;
	usage: { total_tokens: number };
}

export type RerankResult = { index: number; score: number };
