import Dexie, { type EntityTable } from "dexie";
import { DB_VERSION, EMBEDDING_DIM } from "../shared/constants";
import type { ChatMetadata, EmbeddingRecord } from "../shared/types";

// The persistence layer: every embedding the extension has paid Voyage for lives here, and nothing
// else in the codebase opens IndexedDB. Two stores — the vectors, and per-chat metadata recording
// when a chat was last indexed.

const DB_NAME = "claude-chat-navigator";

const BYTES_PER_CHAR = 2;

const db = new Dexie(DB_NAME) as Dexie & {
	embeddings: EntityTable<EmbeddingRecord, "id">;
	chats: EntityTable<ChatMetadata, "chatId">;
};

// Declares the object stores and their indices for every version up to DB_VERSION. The indices are
// the query plan in one place: chatId drives search, messageId per-message lookup, and the compound
// [messageId+contentHash] is what lets isMessageIndexed answer from keys alone. The vector is
// stored but never indexed — an index on it would be meaningless and enormous.
export function defineSchema(): void {
	db.version(DB_VERSION).stores({
		embeddings: "id, chatId, messageId, [messageId+contentHash]",
		chats: "chatId",
	});
}

// Opens the connection, applying any pending upgrade, and asks for durable storage so the index is
// not evicted under disk pressure. Call once before anything else here. A denied persist() is not a
// failure — the data is merely evictable — but a failed open is.
export async function init(): Promise<void> {
	if (db.isOpen()) return;

	defineSchema();
	await db.open();
	await navigator.storage?.persist();
}

// Writes a batch in one transaction, deleting each batched message's existing chunks before putting
// the new ones — replace-by-id alone strands stale trailing chunks when an edited message re-chunks
// to fewer pieces. One transaction, so a half-written batch cannot leave a message whose chunks
// disagree about its content hash.
export async function storeEmbeddings(
	records: EmbeddingRecord[],
): Promise<void> {
	const messageIds: string[] = [
		...new Set(records.map((record) => record.messageId)),
	];

	await db.transaction("rw", db.embeddings, async () => {
		await db.embeddings.where("messageId").anyOf(messageIds).delete();
		await db.embeddings.bulkPut(records);
	});
}

// All usable records for one chat — the candidate set the whole search scores against. Drops any
// record whose vector is not a Float32Array of EMBEDDING_DIM: one written under an old Matryoshka
// dimension is schema-valid but scores as garbage, and dropping it just re-indexes the message.
// Empty for a chat never indexed — expected absence, not an error.
export async function getEmbeddingsForChat(
	chatId: string,
): Promise<EmbeddingRecord[]> {
	return (await db.embeddings.where("chatId").equals(chatId).toArray()).filter(
		(embedding) =>
			embedding.vector instanceof Float32Array &&
			embedding.vector.length === EMBEDDING_DIM,
	);
}

// True when the message is already stored at exactly this content hash — the indexing queue's check
// before spending an API call, so a mismatch means the message was edited and must be re-embedded.
// PERFORMANCE CONTRACT: answers from the [messageId+contentHash] index alone and must never load a
// record, or every skipped message pays the cost of deserialising vectors.
export async function isMessageIndexed(
	messageId: string,
	contentHash: string,
): Promise<boolean> {
	return (
		(await db.embeddings
			.where("[messageId+contentHash]")
			.equals([messageId, contentHash])
			.count()) > 0
	);
}

// The chat's metadata row, lastIndexedAt 0 the first time a chat is seen. Always returns a row, so
// callers never branch on absence.
export async function getOrCreateChat(chatId: string): Promise<ChatMetadata> {
	const lastIndexed = (await db.chats.get(chatId))?.lastIndexedAt;

	return {
		chatId,
		lastIndexedAt: typeof lastIndexed === "number" ? lastIndexed : 0,
	};
}

// Stamps when a chat finished indexing, creating the row if needed. Read back to decide whether a
// reopened chat needs a fresh pass.
export async function markChatIndexed(
	chatId: string,
	timestamp: number,
): Promise<void> {
	await db.chats.put({ chatId, lastIndexedAt: timestamp });
}

// Empties both stores — the options page's clearIndex. Embeddings only: chrome.storage.local is left
// alone so the API key and settings survive.
export async function clearAll(): Promise<void> {
	await db.chats.clear();
	await db.embeddings.clear();
}

// Record count and rough byte total, for the options page's storage display. Approximate by design:
// the browser's real on-disk cost includes index overhead this cannot see.
export async function getStorageStats(): Promise<{
	count: number;
	bytes: number;
}> {
	const storedEmbeddings = await db.embeddings.toArray();
	const count = storedEmbeddings.length;
	let bytes = 0;

	for (const embedding of storedEmbeddings) {
		bytes += estimateRecordSize(embedding);
	}

	return {
		count,
		bytes,
	};
}

// Rough byte cost of one record: vector byteLength plus text at two bytes per character. The vector
// dominates by an order of magnitude, so the string estimate need not be exact.
export function estimateRecordSize(record: EmbeddingRecord): number {
	return record.vector.byteLength + BYTES_PER_CHAR * record.text.length;
}

// The data changes a schema upgrade needs beyond defineSchema's store declarations — reshaping or
// discarding rows an older version wrote. At DB_VERSION 1 there is no earlier version to come from,
// so this returns immediately; each future bump adds one step.
export async function runMigrations(currentVersion: number): Promise<void> {
	return;
}
