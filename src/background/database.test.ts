import "fake-indexeddb/auto";
import { beforeEach, expect, test } from "vitest";
import { EMBEDDING_DIM } from "../shared/constants";
import type { EmbeddingRecord } from "../shared/types";
import {
	clearAll,
	estimateRecordSize,
	getEmbeddingsForChat,
	getOrCreateChat,
	getStorageStats,
	init,
	isMessageIndexed,
	markChatIndexed,
	storeEmbeddings,
} from "./database";

function vector(seed: number): Float32Array {
	return Float32Array.from(
		{ length: EMBEDDING_DIM },
		(_, i) => (seed + i) / 1000,
	);
}

function record(overrides: Partial<EmbeddingRecord> = {}): EmbeddingRecord {
	return {
		id: "msg-1:0",
		chatId: "chat-1",
		messageId: "msg-1",
		chunkIndex: 0,
		text: "the quick brown fox",
		contextPrefix: "",
		vector: vector(1),
		role: "assistant",
		timestamp: 1_700_000_000_000,
		position: 4,
		contentHash: "hash-1",
		...overrides,
	};
}

beforeEach(async () => {
	await init();
	await clearAll();
});

// The whole point of the store: a vector written today must come back bit-for-bit, or every
// similarity score computed against it is quietly wrong.
test("a stored record reads back with its vector byte-identical", async () => {
	const original = record();

	await storeEmbeddings([original]);
	const read = (await getEmbeddingsForChat("chat-1"))[0];

	expect(read).toBeDefined();
	expect(read?.vector).toBeInstanceOf(Float32Array);
	expect(read?.vector).toEqual(original.vector);
});

test("every field of a stored record survives the round trip", async () => {
	const original = record();

	await storeEmbeddings([original]);

	expect((await getEmbeddingsForChat("chat-1"))[0]).toEqual(original);
});

test("getEmbeddingsForChat returns only the requested chat", async () => {
	await storeEmbeddings([
		record({ id: "a:0", messageId: "a", chatId: "chat-1" }),
		record({ id: "b:0", messageId: "b", chatId: "chat-2" }),
	]);

	const embeddings = await getEmbeddingsForChat("chat-1");

	expect(embeddings.map((embedding) => embedding.messageId)).toEqual(["a"]);
});

test("getEmbeddingsForChat returns an empty array for a chat that was never indexed", async () => {
	expect(await getEmbeddingsForChat("chat-never-opened")).toEqual([]);
});

// A record written under a different EMBEDDING_DIM is still schema-valid, so nothing but the
// reader can catch it. Letting one through means a length mismatch inside the dot product.
test("getEmbeddingsForChat drops records whose vector is not EMBEDDING_DIM long", async () => {
	await storeEmbeddings([
		record({ vector: new Float32Array(EMBEDDING_DIM / 2) }),
	]);

	expect(await getEmbeddingsForChat("chat-1")).toEqual([]);
});

// The length is right, so only the type check catches this one. IndexedDB hands back whatever
// shape was written, and a plain array reaching dotProduct is the same garbage as a short vector.
test("getEmbeddingsForChat drops a record whose vector is a plain array", async () => {
	await storeEmbeddings([
		record({
			vector: new Array(EMBEDDING_DIM).fill(0) as unknown as Float32Array,
		}),
	]);

	expect(await getEmbeddingsForChat("chat-1")).toEqual([]);
});

// The two drop tests above store nothing but a bad record, so a reader that always returned an
// empty array would satisfy them. This pins that the filter removes only what it should.
test("getEmbeddingsForChat keeps the usable records alongside a dropped one", async () => {
	await storeEmbeddings([
		record({ id: "msg-1:0", messageId: "msg-1" }),
		record({
			id: "msg-2:0",
			messageId: "msg-2",
			vector: new Float32Array(EMBEDDING_DIM / 2),
		}),
	]);

	const embeddings = await getEmbeddingsForChat("chat-1");

	expect(embeddings).toHaveLength(1);
	expect(embeddings[0]?.messageId).toBe("msg-1");
});

test("isMessageIndexed is true for a stored message at its stored hash", async () => {
	await storeEmbeddings([record({ contentHash: "hash-1" })]);

	expect(await isMessageIndexed("msg-1", "hash-1")).toBe(true);
});

// The edit case, and the reason the hash is half the check: same message, new text, must re-embed.
test("isMessageIndexed is false when the message was edited", async () => {
	await storeEmbeddings([record({ contentHash: "hash-1" })]);

	expect(await isMessageIndexed("msg-1", "hash-2")).toBe(false);
});

test("isMessageIndexed is false for a message that was never stored", async () => {
	expect(await isMessageIndexed("msg-absent", "hash-1")).toBe(false);
});

// Every other case here stores a single chunk, so a check for "exactly one match" would satisfy
// them and then report false for every real multi-chunk message — re-embedding what is already
// stored, at cost, on every pass.
test("isMessageIndexed is true for a message stored as several chunks", async () => {
	await storeEmbeddings([
		record({ id: "msg-1:0", chunkIndex: 0 }),
		record({ id: "msg-1:1", chunkIndex: 1 }),
		record({ id: "msg-1:2", chunkIndex: 2 }),
	]);

	expect(await isMessageIndexed("msg-1", "hash-1")).toBe(true);
});

// Two messages holding identical text hash identically — "thanks" twice in one chat is enough.
// The edited-message test pins that the hash half of the key matters; this pins the id half, so a
// lookup on contentHash alone cannot pass by vouching for a message that was never embedded.
test("isMessageIndexed is false for an unstored message sharing another's hash", async () => {
	await storeEmbeddings([
		record({ messageId: "msg-1", contentHash: "hash-1" }),
	]);

	expect(await isMessageIndexed("msg-2", "hash-1")).toBe(false);
});

test("storeEmbeddings replaces a record with the same id rather than duplicating it", async () => {
	await storeEmbeddings([record({ text: "first" })]);
	await storeEmbeddings([record({ text: "second" })]);

	const embeddings = await getEmbeddingsForChat("chat-1");

	expect(embeddings).toHaveLength(1);
	expect(embeddings[0]?.text).toBe("second");
});

// The shrink-edit case delete-then-put exists for: an edited message that re-chunks to fewer
// pieces must not leave its old trailing chunks searchable at the old hash.
test("storeEmbeddings drops a message's stale chunks when it re-chunks to fewer", async () => {
	await storeEmbeddings([
		record({ id: "msg-1:0", chunkIndex: 0, contentHash: "hash-1" }),
		record({ id: "msg-1:1", chunkIndex: 1, contentHash: "hash-1" }),
		record({ id: "msg-1:2", chunkIndex: 2, contentHash: "hash-1" }),
	]);

	await storeEmbeddings([
		record({ id: "msg-1:0", chunkIndex: 0, contentHash: "hash-edited" }),
	]);

	const embeddings = await getEmbeddingsForChat("chat-1");

	expect(embeddings).toHaveLength(1);
	expect(embeddings[0]?.contentHash).toBe("hash-edited");
	expect(await isMessageIndexed("msg-1", "hash-1")).toBe(false);
});

// The delete is scoped to the messages being written, not to their chat. A filter one level
// too broad wipes every other message the chat already had and passes the shrink-edit test.
test("storeEmbeddings leaves messages outside the batch untouched", async () => {
	await storeEmbeddings([
		record({ id: "msg-1:0", messageId: "msg-1", text: "first" }),
		record({ id: "msg-2:0", messageId: "msg-2", text: "second" }),
	]);

	await storeEmbeddings([
		record({ id: "msg-1:0", messageId: "msg-1", text: "rewritten" }),
	]);

	const embeddings = await getEmbeddingsForChat("chat-1");

	expect(embeddings).toHaveLength(2);
	expect(
		embeddings.find((embedding) => embedding.messageId === "msg-2")?.text,
	).toBe("second");
});

// The other direction of the edit case: an expanded message must end up with all of its new
// chunks, not only the ones whose ids happened to already exist.
test("storeEmbeddings keeps every chunk when a message re-chunks to more", async () => {
	await storeEmbeddings([
		record({ id: "msg-1:0", chunkIndex: 0, contentHash: "hash-1" }),
	]);

	await storeEmbeddings([
		record({ id: "msg-1:0", chunkIndex: 0, contentHash: "hash-grown" }),
		record({ id: "msg-1:1", chunkIndex: 1, contentHash: "hash-grown" }),
		record({ id: "msg-1:2", chunkIndex: 2, contentHash: "hash-grown" }),
	]);

	expect(await getEmbeddingsForChat("chat-1")).toHaveLength(3);
});

// The queue hands over whatever a batch produced, and that is empty whenever every message in
// the pass was already indexed.
test("storeEmbeddings accepts an empty batch without changing what is stored", async () => {
	await storeEmbeddings([record()]);

	await storeEmbeddings([]);

	expect(await getEmbeddingsForChat("chat-1")).toHaveLength(1);
});

test("getOrCreateChat returns a row for a chat that has never been seen", async () => {
	expect(await getOrCreateChat("chat-new")).toEqual({
		chatId: "chat-new",
		lastIndexedAt: 0,
	});
});

test("markChatIndexed is readable through getOrCreateChat", async () => {
	await markChatIndexed("chat-1", 1_700_000_000_000);

	expect((await getOrCreateChat("chat-1")).lastIndexedAt).toBe(
		1_700_000_000_000,
	);
});

// Every re-index after the first stamps a chat that already has a row, so the write has to
// replace rather than insert. An implementation using add satisfies the test above and then
// throws on the second pass of any chat the user reopens.
test("markChatIndexed overwrites an existing timestamp", async () => {
	await markChatIndexed("chat-1", 1_700_000_000_000);
	await markChatIndexed("chat-1", 1_800_000_000_000);

	expect((await getOrCreateChat("chat-1")).lastIndexedAt).toBe(
		1_800_000_000_000,
	);
});

// IndexedDB hands back whatever an older version wrote, and Dexie's types vouch for none of it.
// A non-number reaching a caller's freshness comparison makes it false forever, so the chat never
// re-indexes and nothing reports a fault.
test("getOrCreateChat falls back to 0 when the stored timestamp is not a number", async () => {
	await markChatIndexed("chat-1", "yes" as unknown as number);

	expect((await getOrCreateChat("chat-1")).lastIndexedAt).toBe(0);
});

test("clearAll empties the embeddings and the chat metadata", async () => {
	await storeEmbeddings([record()]);
	await markChatIndexed("chat-1", 1_700_000_000_000);

	await clearAll();

	expect(await getEmbeddingsForChat("chat-1")).toEqual([]);
	expect((await getOrCreateChat("chat-1")).lastIndexedAt).toBe(0);
});

test("getStorageStats counts the stored records", async () => {
	await storeEmbeddings([
		record({ id: "a:0", messageId: "a" }),
		record({ id: "b:0", messageId: "b" }),
	]);

	const stats = await getStorageStats();

	expect(stats.count).toBe(2);
	expect(stats.bytes).toBeGreaterThanOrEqual(2 * EMBEDDING_DIM * 4);
});

// A fresh install has nothing stored and the options page can be opened right away. Summing with
// reduce and no initial value throws on an empty array, so this pins the zero case against a
// later rewrite that looks tidier.
test("getStorageStats reports zeroes for an empty store", async () => {
	expect(await getStorageStats()).toEqual({ count: 0, bytes: 0 });
});

// Storage usage is what sits on disk, not what search can use. getEmbeddingsForChat drops a
// record whose vector fails the dimension check; reusing that filter here would hide exactly the
// stale records the user opened the page to find.
test("getStorageStats counts a record whose vector is unusable", async () => {
	await storeEmbeddings([
		record({ vector: new Float32Array(EMBEDDING_DIM / 2) }),
	]);

	expect((await getStorageStats()).count).toBe(1);
});

// The vector is 4 KB and the text is a few dozen bytes, so an estimate that forgot the vector
// would be off by orders of magnitude rather than a little.
test("estimateRecordSize is at least the vector's own byte length", async () => {
	expect(estimateRecordSize(record())).toBeGreaterThanOrEqual(
		EMBEDDING_DIM * 4,
	);
});

// The vector dwarfs the text, so a lower bound on the total cannot tell whether the text was
// counted at all. Two records differing only in text isolate that half of the sum.
test("estimateRecordSize grows with the length of the text", async () => {
	const short = estimateRecordSize(record({ text: "ab" }));
	const long = estimateRecordSize(record({ text: "abcd" }));

	expect(long - short).toBe(4);
});

// contextPrefix holds the other half of a record's stored text, and for a bundled short message it
// is the larger half. Counting only text under-reports the index by far more than a rounding error.
test("estimateRecordSize counts the context prefix too", () => {
	const bare = estimateRecordSize(record({ contextPrefix: "" }));
	const withContext = estimateRecordSize(record({ contextPrefix: "abcd" }));

	expect(withContext - bare).toBe(8);
});
