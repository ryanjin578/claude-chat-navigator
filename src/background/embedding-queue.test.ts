import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	EMBEDDING_DIM,
	MAX_BATCH_SIZE,
	MAX_BATCH_TOKENS,
	MAX_TOKENS_PER_CHUNK,
} from "../shared/constants";
import { NetworkError } from "../shared/errors";
import type { EmbeddingRecord, Message, MessageChunk } from "../shared/types";

// Voyage is mocked; the database, chunker, and text-cleaner are real, because what is under test is
// how the queue spends money and what it leaves behind when a call fails. Modules are re-imported
// per test — the queue, the pause flag, and the running flag are all module-level state.

const voyage = vi.hoisted(() => ({
	embedDocuments: vi.fn(),
}));

vi.mock("./voyage-client", () => voyage);

let embeddingQueue: typeof import("./embedding-queue");
let database: typeof import("./database");

// Long enough that chunkMessage neither bundles it into its predecessor nor splits it: one message
// in, one chunk out, so batch arithmetic in these tests counts messages.
const ONE_CHUNK_TEXT = "the quick brown fox jumps over the lazy dog. ".repeat(
	10,
);

// A chunk right at the per-chunk ceiling, so MAX_BATCH_TOKENS binds before MAX_BATCH_SIZE does.
const FULL_CHUNK_TEXT = "x".repeat(MAX_TOKENS_PER_CHUNK * 4);

function vectorFor(seed: number): Float32Array {
	return Float32Array.from({ length: EMBEDDING_DIM }, (_, i) =>
		i === 0 ? seed / 100 : 0,
	);
}

function message(overrides: Partial<Message> = {}): Message {
	return {
		id: "msg-1",
		chatId: "chat-1",
		role: "assistant",
		text: ONE_CHUNK_TEXT,
		timestamp: 1_700_000_000_000,
		position: 0,
		contentHash: "hash-1",
		...overrides,
	};
}

// The record a completed drain would have written for a message, for seeding "already indexed".
function recordFor(source: Message): EmbeddingRecord {
	return {
		id: `${source.id}:0`,
		chatId: source.chatId,
		messageId: source.id,
		chunkIndex: 0,
		text: source.text,
		contextPrefix: "",
		vector: vectorFor(1),
		role: source.role,
		timestamp: source.timestamp,
		position: source.position,
		contentHash: source.contentHash,
	};
}

function chunk(
	messageId: string,
	chunkIndex: number,
	text: string,
): MessageChunk {
	return {
		messageId,
		chatId: "chat-1",
		chunkIndex,
		text,
		contextPrefix: "",
		role: "assistant",
		timestamp: 1_700_000_000_000,
		position: 0,
		contentHash: `${messageId}-hash`,
	};
}

function messages(count: number): Message[] {
	return Array.from({ length: count }, (_, i) =>
		message({ id: `msg-${i}`, position: i, contentHash: `hash-${i}` }),
	);
}

beforeEach(async () => {
	vi.resetModules();
	vi.clearAllMocks();

	database = await import("./database");
	embeddingQueue = await import("./embedding-queue");

	await database.init();
	await database.clearAll();

	voyage.embedDocuments.mockImplementation(async (texts: string[]) =>
		texts.map((_text, index) => vectorFor(index)),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
});

// Summing the map's values with no starting total throws on a fresh queue instead of answering 0,
// and the counting test never reaches that path.
test("a fresh queue is zero deep", () => {
	expect(embeddingQueue.getQueueDepth()).toBe(0);
});

test("getQueueDepth counts the messages waiting across every chat", () => {
	embeddingQueue.enqueueMessages(messages(2), "chat-1");
	embeddingQueue.enqueueMessages(
		[message({ id: "msg-9", chatId: "chat-2" })],
		"chat-2",
	);

	expect(embeddingQueue.getQueueDepth()).toBe(3);
});

// The content script re-sends the whole chat every visit, and nothing is stored yet for the
// database check to catch, so this is the only thing standing between a revisit and a double bill.
test("enqueueMessages skips a message already waiting at the same content hash", () => {
	embeddingQueue.enqueueMessages([message()], "chat-1");
	embeddingQueue.enqueueMessages([message()], "chat-1");

	expect(embeddingQueue.getQueueDepth()).toBe(1);
});

test("enqueueMessages queues a message again once its content hash changes", () => {
	embeddingQueue.enqueueMessages([message()], "chat-1");
	embeddingQueue.enqueueMessages(
		[message({ contentHash: "hash-edited" })],
		"chat-1",
	);

	expect(embeddingQueue.getQueueDepth()).toBe(2);
});

test("a queue with no drain running reports itself idle", () => {
	expect(embeddingQueue.isQueueRunning()).toBe(false);
});

// commit

test("isMessageAlreadyIndexed is true for a message stored at that hash", async () => {
	await database.storeEmbeddings([recordFor(message())]);

	expect(await embeddingQueue.isMessageAlreadyIndexed("msg-1", "hash-1")).toBe(
		true,
	);
});

test("isMessageAlreadyIndexed is false once the message content changes", async () => {
	await database.storeEmbeddings([recordFor(message())]);

	expect(
		await embeddingQueue.isMessageAlreadyIndexed("msg-1", "hash-edited"),
	).toBe(false);
});

// commit

test("batchMessages caps a batch at MAX_BATCH_SIZE chunks", () => {
	const batches = embeddingQueue.batchMessages(
		Array.from({ length: MAX_BATCH_SIZE + 5 }, (_, i) =>
			chunk(`msg-${i}`, 0, "tiny"),
		),
	);

	expect(batches).toHaveLength(2);
	expect(batches[0]).toHaveLength(MAX_BATCH_SIZE);
	expect(batches[1]).toHaveLength(5);
});

test("batchMessages caps a batch at the MAX_BATCH_TOKENS budget", () => {
	const perBatch = Math.floor(MAX_BATCH_TOKENS / MAX_TOKENS_PER_CHUNK);

	const batches = embeddingQueue.batchMessages(
		Array.from({ length: perBatch + 3 }, (_, i) =>
			chunk(`msg-${i}`, 0, FULL_CHUNK_TEXT),
		),
	);

	expect(batches[0]).toHaveLength(perBatch);
	expect(batches[1]).toHaveLength(3);
});

// storeEmbeddings replaces a message's chunks wholesale, so a message straddling two batches would
// have its first half deleted when its second half landed.
test("batchMessages never splits one message's chunks across batches", () => {
	const perBatch = Math.floor(MAX_BATCH_TOKENS / MAX_TOKENS_PER_CHUNK);
	const chunks = [
		...Array.from({ length: perBatch - 1 }, (_, i) =>
			chunk(`msg-${i}`, 0, FULL_CHUNK_TEXT),
		),
		chunk("msg-long", 0, FULL_CHUNK_TEXT),
		chunk("msg-long", 1, FULL_CHUNK_TEXT),
		chunk("msg-long", 2, FULL_CHUNK_TEXT),
	];

	const batches = embeddingQueue.batchMessages(chunks);
	const holdingLong = batches.filter((batch) =>
		batch.some((piece) => piece.messageId === "msg-long"),
	);

	expect(holdingLong).toHaveLength(1);
	expect(
		holdingLong[0]?.filter((piece) => piece.messageId === "msg-long"),
	).toHaveLength(3);
});

// The last group never meets a boundary inside the loop, so the cap that rejects it can only be
// applied after it — an unchecked tail quietly ships one batch over budget.
test("batchMessages applies the token cap to the final group", () => {
	const perBatch = Math.floor(MAX_BATCH_TOKENS / MAX_TOKENS_PER_CHUNK);

	const batches = embeddingQueue.batchMessages(
		Array.from({ length: perBatch + 1 }, (_, i) =>
			chunk(`msg-${i}`, 0, FULL_CHUNK_TEXT),
		),
	);

	expect(batches).toHaveLength(2);
	expect(batches[0]).toHaveLength(perBatch);
	expect(batches[1]).toHaveLength(1);
});

// contextPrefix is sent to Voyage in front of every chunk that carries one, so a budget counting
// text alone understates an anchored batch by the length of its anchors.
test("batchMessages counts contextPrefix against the token budget", () => {
	const anchored = Array.from({ length: 25 }, (_, i) => ({
		...chunk(`msg-${i}`, 0, "tiny"),
		contextPrefix: FULL_CHUNK_TEXT,
	}));

	expect(embeddingQueue.batchMessages(anchored).length).toBeGreaterThan(1);
});

// One message over the budget on its own still ships whole. The batch it opens must not be preceded
// by the empty one that closing an unstarted batch would leave.
test("batchMessages opens no empty batch for an oversized first message", () => {
	const perBatch = Math.floor(MAX_BATCH_TOKENS / MAX_TOKENS_PER_CHUNK);

	const batches = embeddingQueue.batchMessages(
		Array.from({ length: perBatch + 1 }, (_, i) =>
			chunk("msg-huge", i, FULL_CHUNK_TEXT),
		),
	);

	expect(batches).toHaveLength(1);
	expect(batches[0]).toHaveLength(perBatch + 1);
});

test("batchMessages returns nothing for nothing", () => {
	expect(embeddingQueue.batchMessages([])).toEqual([]);
});

// commit

test("handleBatchSuccess logs the chunk count and nothing else", () => {
	const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

	embeddingQueue.handleBatchSuccess([
		chunk("msg-1", 0, ONE_CHUNK_TEXT),
		chunk("msg-1", 1, ONE_CHUNK_TEXT),
	]);

	expect(consoleLog).toHaveBeenCalledTimes(1);
	expect(consoleLog.mock.calls[0]).toEqual([
		"[INFO] embedding batch stored",
		{ chunkCount: 2 },
	]);
});

test("handleBatchFailure logs the error name and chunk count and nothing else", () => {
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

	embeddingQueue.handleBatchFailure(
		[chunk("msg-1", 0, ONE_CHUNK_TEXT), chunk("msg-1", 1, ONE_CHUNK_TEXT)],
		new NetworkError("voyage never answered"),
	);

	expect(consoleError).toHaveBeenCalledTimes(1);
	expect(consoleError.mock.calls[0]).toEqual([
		"[ERROR] embedding batch failed",
		{ chunkCount: 2, errorName: "NetworkError" },
	]);
});

// SECURITY: logger.ts guards context against its allowlist but cannot protect the message argument,
// so this pins the rule from the calling side: the failure's own message never reaches the console.
test("handleBatchFailure keeps the failure's message out of the console", () => {
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	const plantedText = "how do I get the observer to stop firing mid-stream";

	embeddingQueue.handleBatchFailure(
		[chunk("msg-1", 0, plantedText)],
		new NetworkError(`voyage rejected "${plantedText}"`, 400),
	);

	expect(JSON.stringify(consoleError.mock.calls)).not.toContain(plantedText);
});

// commit

// The MV3 trap. A timer-based drain looks fine in a test and silently stops indexing in the field,
// because the worker is killed about 30 seconds after it goes idle.
test("processQueue registers no timer", async () => {
	const registerInterval = vi.spyOn(globalThis, "setInterval");
	embeddingQueue.enqueueMessages([message()], "chat-1");

	await embeddingQueue.processQueue();

	expect(registerInterval).not.toHaveBeenCalled();
});

// The cost contract: a revisited chat is the common case, and every redundant embed is real money.
test("a message already indexed at that hash costs no Voyage call", async () => {
	await database.storeEmbeddings([recordFor(message())]);
	embeddingQueue.enqueueMessages([message()], "chat-1");

	await embeddingQueue.processQueue();

	expect(voyage.embedDocuments).not.toHaveBeenCalled();
});

test("an edited message is embedded again", async () => {
	await database.storeEmbeddings([recordFor(message())]);
	embeddingQueue.enqueueMessages(
		[message({ contentHash: "hash-edited" })],
		"chat-1",
	);

	await embeddingQueue.processQueue();

	expect(voyage.embedDocuments).toHaveBeenCalledTimes(1);
});

test("a drained chat is emptied from the queue and stamped as indexed", async () => {
	embeddingQueue.enqueueMessages(messages(3), "chat-1");

	await embeddingQueue.processQueue();

	expect(embeddingQueue.getQueueDepth()).toBe(0);
	expect(
		(await database.getOrCreateChat("chat-1")).lastIndexedAt,
	).toBeGreaterThan(0);
});

// Voyage returns vectors in the order the texts went out. Pairing them back up by anything other
// than that order is wrong in a way no later stage can detect — every result is just subtly bad.
test("each chunk is stored with the vector Voyage returned for it", async () => {
	embeddingQueue.enqueueMessages(messages(3), "chat-1");

	await embeddingQueue.processQueue();
	const stored = await database.getEmbeddingsForChat("chat-1");

	expect(stored).toHaveLength(3);
	for (const [index, id] of ["msg-0", "msg-1", "msg-2"].entries()) {
		expect(stored.find((record) => record.messageId === id)?.vector).toEqual(
			vectorFor(index),
		);
	}
});

test("message text is cleaned before it is embedded", async () => {
	embeddingQueue.enqueueMessages(
		[message({ text: `Great question! ${ONE_CHUNK_TEXT}` })],
		"chat-1",
	);

	await embeddingQueue.processQueue();

	expect(voyage.embedDocuments.mock.calls[0]?.[0]?.[0]).not.toContain(
		"Great question",
	);
});

// The predecessor is chunker context, not queue state: a short message bundles into the one before
// it whether or not that one still needs embedding.
test("a message is chunked against the message before it, already indexed or not", async () => {
	const first = message({ id: "msg-0", position: 0, contentHash: "hash-0" });
	const second = message({
		id: "msg-1",
		position: 1,
		text: "yes, do that",
		contentHash: "hash-1",
	});
	await database.storeEmbeddings([recordFor(first)]);
	embeddingQueue.enqueueMessages([first, second], "chat-1");

	await embeddingQueue.processQueue();

	expect(voyage.embedDocuments).toHaveBeenCalledWith([
		expect.stringContaining("quick brown fox"),
	]);
});

// The record keeps both halves: the message's own words for the result card, the context it was
// embedded with for rerank. Storing only the glued string is what put Claude's text on a user card.
test("a bundled message stores its own text apart from its borrowed context", async () => {
	const first = message({ id: "msg-0", position: 0, contentHash: "hash-0" });
	const second = message({
		id: "msg-1",
		position: 1,
		text: "yes, do that",
		contentHash: "hash-1",
	});
	embeddingQueue.enqueueMessages([first, second], "chat-1");

	await embeddingQueue.processQueue();
	const stored = await database.getEmbeddingsForChat("chat-1");
	const reply = stored.find((record) => record.messageId === "msg-1");

	expect(reply?.text).toBe("yes, do that");
	expect(reply?.contextPrefix).toContain("quick brown fox");
});

// What goes to Voyage is the two fields joined, which is exactly what chunker built before the
// split. Embedding text alone would drop the subject the bundle exists to supply.
test("the embedded string is contextPrefix joined to text", async () => {
	const first = message({ id: "msg-0", position: 0, contentHash: "hash-0" });
	const second = message({
		id: "msg-1",
		position: 1,
		text: "yes, do that",
		contentHash: "hash-1",
	});
	embeddingQueue.enqueueMessages([first, second], "chat-1");

	await embeddingQueue.processQueue();
	const stored = await database.getEmbeddingsForChat("chat-1");
	const reply = stored.find((record) => record.messageId === "msg-1");
	const sent = voyage.embedDocuments.mock.calls[0]?.[0];

	expect(sent).toContain(`${reply?.contextPrefix}${reply?.text}`);
});

// Crash consistency. A batch is embedded whole before any of it is written, so the store holds
// completed batches and never half of one.
test("a failed batch aborts the drain and leaves no partial writes", async () => {
	const perBatch = Math.floor(MAX_BATCH_TOKENS / MAX_TOKENS_PER_CHUNK);
	voyage.embedDocuments
		.mockImplementationOnce(async (texts: string[]) =>
			texts.map((_text, index) => vectorFor(index)),
		)
		.mockRejectedValueOnce(new NetworkError("voyage never answered"));
	embeddingQueue.enqueueMessages(
		messages(perBatch * 3).map((queued) => ({
			...queued,
			text: FULL_CHUNK_TEXT,
		})),
		"chat-1",
	);

	await embeddingQueue.processQueue();
	const stored = await database.getEmbeddingsForChat("chat-1");

	expect(voyage.embedDocuments).toHaveBeenCalledTimes(2);
	expect(stored).toHaveLength(perBatch);
	expect(stored.every((record) => Number(record.position) < perBatch)).toBe(
		true,
	);
});

test("a failed drain leaves the chat unstamped", async () => {
	voyage.embedDocuments.mockRejectedValue(
		new NetworkError("voyage never answered"),
	);
	embeddingQueue.enqueueMessages([message()], "chat-1");

	await embeddingQueue.processQueue();

	expect((await database.getOrCreateChat("chat-1")).lastIndexedAt).toBe(0);
});

// A drain that throws past its own cleanup leaves the running flag up, and every later drain then
// returns at once — indexing stops for the life of the worker with nothing logged.
test("a failed drain releases the queue for the next one", async () => {
	voyage.embedDocuments.mockRejectedValueOnce(
		new NetworkError("voyage never answered"),
	);
	embeddingQueue.enqueueMessages([message()], "chat-1");
	await embeddingQueue.processQueue();

	embeddingQueue.enqueueMessages([message()], "chat-1");
	await embeddingQueue.processQueue();

	expect(embeddingQueue.isQueueRunning()).toBe(false);
	expect(voyage.embedDocuments).toHaveBeenCalledTimes(2);
});

test("a paused queue embeds nothing and keeps its messages", async () => {
	embeddingQueue.pauseQueue();
	embeddingQueue.enqueueMessages([message()], "chat-1");

	await embeddingQueue.processQueue();

	expect(voyage.embedDocuments).not.toHaveBeenCalled();
	expect(embeddingQueue.getQueueDepth()).toBe(1);
});

test("resuming lets the next drain run", async () => {
	embeddingQueue.pauseQueue();
	embeddingQueue.enqueueMessages([message()], "chat-1");
	await embeddingQueue.processQueue();

	embeddingQueue.resumeQueue();
	await embeddingQueue.processQueue();

	expect(voyage.embedDocuments).toHaveBeenCalledTimes(1);
});

// Two chats opening at once must not both drain the same queue — the guard has to be set before the
// first await, or the second call gets past it while the first is still embedding.
test("a drain started while one is running does not embed the same chunks twice", async () => {
	let releaseEmbed: (vectors: Float32Array[]) => void = () => {};
	voyage.embedDocuments.mockImplementationOnce(
		() =>
			new Promise<Float32Array[]>((resolve) => {
				releaseEmbed = resolve;
			}),
	);
	embeddingQueue.enqueueMessages([message()], "chat-1");

	const firstDrain = embeddingQueue.processQueue();
	await embeddingQueue.processQueue();
	expect(embeddingQueue.isQueueRunning()).toBe(true);

	await vi.waitFor(() => expect(voyage.embedDocuments).toHaveBeenCalled());
	releaseEmbed([vectorFor(0)]);
	await firstDrain;

	expect(voyage.embedDocuments).toHaveBeenCalledTimes(1);
	expect(embeddingQueue.isQueueRunning()).toBe(false);
});

// A chat opened while another is embedding enqueues and gets turned away by the running drain.
// Clearing the whole queue when that drain ends would drop it without a trace.
test("a message enqueued during a drain is still embedded", async () => {
	let releaseEmbed: (vectors: Float32Array[]) => void = () => {};
	voyage.embedDocuments.mockImplementationOnce(
		() =>
			new Promise<Float32Array[]>((resolve) => {
				releaseEmbed = resolve;
			}),
	);
	embeddingQueue.enqueueMessages([message()], "chat-1");

	const firstDrain = embeddingQueue.processQueue();
	embeddingQueue.enqueueMessages(
		[message({ id: "msg-9", chatId: "chat-2", contentHash: "hash-9" })],
		"chat-2",
	);
	await embeddingQueue.processQueue();
	await vi.waitFor(() => expect(voyage.embedDocuments).toHaveBeenCalled());
	releaseEmbed([vectorFor(0)]);
	await firstDrain;
	await embeddingQueue.processQueue();

	expect(
		(await database.getEmbeddingsForChat("chat-2")).map(
			(record) => record.messageId,
		),
	).toEqual(["msg-9"]);
});
