import { MAX_BATCH_SIZE, MAX_BATCH_TOKENS } from "../shared/constants";
import { EmbeddingError } from "../shared/errors";
import { log } from "../shared/logger";
import type { Message, MessageChunk } from "../shared/types";
import { chunkMessage, estimateTokenCount } from "./chunker";
import { isMessageIndexed, markChatIndexed, storeEmbeddings } from "./database";
import { cleanText } from "./text-cleaner";
import { embedDocuments } from "./voyage-client";

// Visited-eager indexing: a chat's messages are queued when the user opens it, embedded in batches,
// and stored. The only place the extension spends money on document embeddings, and the only writer
// of the vector store.

// No timers anywhere in this file. An MV3 service worker is killed after ~30s idle and takes any
// setInterval with it, so the queue drains on the call that fills it rather than on a schedule.

// COST CONTRACT: every message passes isMessageAlreadyIndexed before it is chunked or embedded. A
// reopened chat is the common case rather than the rare one, and a redundant embed is real money.

// Pending messages per chat, in the order they appear in the conversation. Memory-only: a drain the
// worker dies partway through is simply re-enqueued the next time the chat is opened, and what
// already landed costs nothing to skip.
const queued = new Map<string, Message[]>(); // keyed by chatId

let draining = false;
let paused = false;

export function isQueueRunning(): boolean {
	return draining;
}

export function pauseQueue(): void {
	paused = true;
}

export function resumeQueue(): void {
	paused = false;
}

// Messages waiting across every chat, for the panel's indexing progress.
export function getQueueDepth(): number {
	let numMessages = 0;

	for (const messages of queued.values()) {
		numMessages += messages.length;
	}

	return numMessages;
}

// Appends messages to their chat's pending list, skipping any already queued at the same content
// hash — the content script re-sends the whole chat on every visit, and a message queued twice is
// embedded twice, the database check having nothing stored yet to catch it on.
export function enqueueMessages(messages: Message[], chatId: string): void {
	let enqueued = queued.get(chatId);

	if (enqueued === undefined) {
		enqueued = [];
		queued.set(chatId, enqueued);
	}

	for (const message of messages) {
		if (
			!enqueued.some(
				(msg) =>
					msg.id === message.id && msg.contentHash === message.contentHash,
			)
		) {
			enqueued.push(message);
		}
	}
}

// True when this exact message content is already embedded — the gate every message passes before
// costing an API call. A hash mismatch means the message was edited and must be re-embedded.
export async function isMessageAlreadyIndexed(
	messageId: string,
	contentHash: string,
): Promise<boolean> {
	return isMessageIndexed(messageId, contentHash);
}

// Groups chunks into requests capped by MAX_BATCH_SIZE and a cumulative MAX_BATCH_TOKENS budget
// counted over contextPrefix + text, the string actually sent,
// flushing on whichever binds first — tokens for ordinary chunks, count only for a run of very
// short ones. One message's chunks always stay in a single batch: storeEmbeddings replaces a
// message's chunks wholesale, so a message split across two batches loses the half that landed
// first.
export function batchMessages(chunks: MessageChunk[]): MessageChunk[][] {
	const groups: MessageChunk[][] = [];
	let group: MessageChunk[] = [];
	let messageId: null | string = null;

	for (const chunk of chunks) {
		if (chunk.messageId !== messageId) {
			if (group.length > 0) groups.push(group);
			group = [];
			messageId = chunk.messageId;
		}

		group.push(chunk);
	}

	if (group.length > 0) groups.push(group);

	const batches: MessageChunk[][] = [];
	let currentBatch: MessageChunk[] = [];
	let currentBatchTokens = 0;

	for (const messageChunks of groups) {
		let groupTokens = 0;

		for (const chunk of messageChunks) {
			groupTokens += estimateTokenCount(`${chunk.contextPrefix}${chunk.text}`);
		}

		if (
			currentBatch.length + messageChunks.length <= MAX_BATCH_SIZE &&
			currentBatchTokens + groupTokens <= MAX_BATCH_TOKENS
		) {
			currentBatch.push(...messageChunks);
			currentBatchTokens += groupTokens;
		} else {
			if (currentBatch.length > 0) batches.push(currentBatch);
			currentBatch = messageChunks;
			currentBatchTokens = groupTokens;
		}
	}

	if (currentBatch.length > 0) batches.push(currentBatch);

	return batches;
}

// Records that a batch reached the store, chunk count only — chunk text never reaches a log.
export function handleBatchSuccess(batch: MessageChunk[]): void {
	log("info", "embedding batch stored", { chunkCount: batch.length });
}

// SECURITY: a Voyage failure can carry the API key or message text in its message and body, so this
// logs the error's name and the batch size and never the error itself.
// Records a batch the drain gave up on. Retries are already spent by this point — voyage-client
// backs off internally — so reaching here means the batch is not worth another call.
export function handleBatchFailure(batch: MessageChunk[], error: Error): void {
	log("error", "embedding batch failed", {
		chunkCount: batch.length,
		errorName: error.name,
	});
}

// Drains every queued chat: skip what is already indexed, clean and chunk the rest, then embed each
// chunk as contextPrefix + text and store batch by batch, stamping the chat with markChatIndexed
// once all of its batches land. A record keeps both strings, so the panel can show the message's own
// words while rerank still sees the context they were embedded with. Each
// message is chunked against the message before it in the enqueued list, indexed or not, since the
// context anchor needs that text either way. A second call while a drain is running returns at once
// rather than embedding the same chunks twice.
// The recovery boundary for indexing: a batch that fails aborts the drain through handleBatchFailure
// without throwing, leaving whole batches stored and never half of one. What was not reached is
// dropped from the queue and re-enqueued on the next visit.
export async function processQueue(): Promise<void> {
	if (paused || draining) return;
	draining = true;

	try {
		for (const [chatId, messages] of queued) {
			queued.delete(chatId);

			const cleaned = messages.map((message) => ({
				...message,
				text: cleanText(message.text),
			}));
			const chunks: MessageChunk[] = [];
			let predecessor: Message | null = null;

			for (const message of cleaned) {
				if (!(await isMessageAlreadyIndexed(message.id, message.contentHash))) {
					chunks.push(...chunkMessage(message, predecessor));
				}
				predecessor = message;
			}

			for (const batch of batchMessages(chunks)) {
				try {
					const vectors = await embedDocuments(
						batch.map((chunk) => `${chunk.contextPrefix}${chunk.text}`),
					);
					const records = batch.map((chunk, i) => {
						const vector = vectors[i];
						if (vector === undefined) {
							throw new EmbeddingError(
								"fewer vectors returned than chunks sent",
							);
						}
						return {
							...chunk,
							id: `${chunk.messageId}:${chunk.chunkIndex}`,
							vector,
						};
					});
					await storeEmbeddings(records);
					handleBatchSuccess(batch);
				} catch (error) {
					handleBatchFailure(
						batch,
						error instanceof Error ? error : new Error("non-error thrown"),
					);
					queued.clear();
					return;
				}
			}

			await markChatIndexed(chatId, Date.now());
		}
	} finally {
		draining = false;
	}
}
