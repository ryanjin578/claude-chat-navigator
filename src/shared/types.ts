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

export interface ChatMetadata {
	chatId: string;
	lastIndexedAt: number;
}
