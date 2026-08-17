import {
	CHUNK_OVERLAP_RATIO,
	MAX_TOKENS_PER_CHUNK,
	SHORT_MESSAGE_THRESHOLD,
} from "../shared/constants";
import type { Message, MessageChunk } from "../shared/types";

// Turns a message into the units that actually get embedded. Everything downstream — the
// batcher, the vectors, the records in IndexedDB — counts chunks, never messages.

const CHARS_PER_TOKEN = 4;
const BLANK_LINE = "\n\n";

// Approximate token count for a string, from its length in characters — roughly four per token.
// Callers only ever compare it against a budget (MAX_TOKENS_PER_CHUNK, the batcher's per-request
// cap), so it rounds up: a count under the true one lets an over-budget chunk or batch through.
export function estimateTokenCount(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

// Character offsets of the blank lines between paragraphs — the preferred cut, since one
// paragraph is one thought. Each offset is the index where the text after the blank line begins,
// the same convention findSentenceBoundaries uses.
export function findParagraphBoundaries(text: string): number[] {
	const paragraphBoundaries: number[] = [];
	let nextIndex: number = 0;

	while (true) {
		const index = text.indexOf(BLANK_LINE, nextIndex);

		if (index === -1) break;

		nextIndex = index + BLANK_LINE.length;
		paragraphBoundaries.push(nextIndex);
	}

	return paragraphBoundaries;
}

// Character offsets one past a sentence-ending . ? or !, same convention as
// findParagraphBoundaries. The fallback cut when a single paragraph is over budget by itself.
export function findSentenceBoundaries(text: string): number[] {
	return [...text.matchAll(/[.?!]\s+/g)].map(
		(match) => match.index + match[0].length,
	);
}

// How many tokens from the end of one piece splitAtSemanticBoundaries repeats at the start of the
// next, derived from maxTokens and CHUNK_OVERLAP_RATIO. The repeat carries the lead-in across a
// cut, so a thought running from one piece into the next is embedded whole in the second.
export function calculateOverlap(maxTokens: number): number {
	return Math.floor(maxTokens * CHUNK_OVERLAP_RATIO);
}

// The text lying between consecutive boundaries, which is what the finders describe but do not
// return — they give breaks only, so the two ends of the text are supplied here. A break already
// sitting at text.length covers no characters, and that empty segment is dropped rather than
// embedded.
function segmentsBetweenBoundaries(
	text: string,
	boundaries: number[],
): string[] {
	const edges = [0, ...boundaries, text.length];
	const segments: string[] = [];

	for (let i = 0; i < edges.length - 1; i++) {
		const start = edges[i];
		const end = edges[i + 1];

		if (start === undefined || end === undefined) continue;

		const segment = text.slice(start, end);

		if (segment !== "") segments.push(segment);
	}

	return segments;
}

// Splits text into pieces each inside maxTokens, returning [text] unchanged when it already fits.
// Budgets are tokens but boundaries are character offsets: measure each candidate piece with
// estimateTokenCount, never convert a token count back into an offset. Pieces overlap by whole
// paragraphs or sentences. A stretch with neither is cut at maxTokens * 4 characters, the last
// resort and the only cut that can sever a word.
export function splitAtSemanticBoundaries(
	text: string,
	maxTokens: number,
): string[] {
	if (estimateTokenCount(text) <= maxTokens) return [text];

	const hardCutSize = maxTokens * CHARS_PER_TOKEN;
	const units: string[] = [];

	for (const paragraph of segmentsBetweenBoundaries(
		text,
		findParagraphBoundaries(text),
	)) {
		if (estimateTokenCount(paragraph) <= maxTokens) {
			units.push(paragraph);
			continue;
		}

		for (const sentence of segmentsBetweenBoundaries(
			paragraph,
			findSentenceBoundaries(paragraph),
		)) {
			if (estimateTokenCount(sentence) <= maxTokens) {
				units.push(sentence);
				continue;
			}

			for (let i = 0; i < sentence.length; i += hardCutSize) {
				units.push(sentence.slice(i, i + hardCutSize));
			}
		}
	}

	const overlap = calculateOverlap(maxTokens);
	const pieces: string[] = [];
	let start = 0;

	while (start < units.length) {
		let end = start;
		let piece = "";

		while (end < units.length) {
			const unit = units[end];

			if (unit === undefined) break;
			if (estimateTokenCount(piece + unit) > maxTokens) break;

			piece += unit;
			end++;
		}

		pieces.push(piece);

		if (end >= units.length) break;

		// Stopping at start + 1 keeps start increasing, so a raised CHUNK_OVERLAP_RATIO cannot
		// stall the loop on a piece it re-emits forever.
		let nextStart = end;
		let repeated = "";

		while (nextStart > start + 1) {
			const previous = units[nextStart - 1];

			if (previous === undefined) break;
			if (estimateTokenCount(previous + repeated) > overlap) break;

			repeated = previous + repeated;
			nextStart--;
		}

		start = nextStart;
	}

	return pieces;
}

// One chunk out of two messages: the predecessor's text, then the short one's, because "yes, do
// that" has no subject to embed alone. Every other field is the short message's own — a result
// jumps to the message the user actually sent, not to the one before it.
export function bundleShortMessage(
	message: Message,
	predecessor: Message,
): MessageChunk {
	const room =
		MAX_TOKENS_PER_CHUNK * CHARS_PER_TOKEN -
		message.text.length -
		BLANK_LINE.length;

	const bundledText = `${predecessor.text.slice(-room)}${BLANK_LINE}${message.text}`;

	return {
		messageId: message.id,
		chatId: message.chatId,
		chunkIndex: 0,
		text: bundledText,
		role: message.role,
		timestamp: message.timestamp,
		position: message.position,
		contentHash: message.contentHash,
	};
}

// True when the message's text is over MAX_TOKENS_PER_CHUNK, which is chunkMessage's signal to
// split it. Assumes cleanText has run — filler counted here would split a message that fits.
export function needsChunking(message: Message): boolean {
	return estimateTokenCount(message.text) > MAX_TOKENS_PER_CHUNK;
}

// Returns chunkText behind a "User asked <context>. Claude responded:" prefix. Chunk 3 of an
// answer carries no subject of its own; the anchor supplies one. context is cut to a single
// sentence so the anchor cannot crowd out the chunk it introduces.
export function prependContextAnchor(
	chunkText: string,
	context: string,
): string {
	if (context === "") return chunkText;

	const firstSentenceOfContext = context
		.slice(0, findSentenceBoundaries(context)[0])
		.trim();

	return `User asked ${firstSentenceOfContext} Claude responded:${BLANK_LINE}${chunkText}`;
}

// The entry point: one message in, the chunks that get embedded out, chunkIndex counting from 0
// and every other field copied off the message. Three outcomes — under SHORT_MESSAGE_THRESHOLD it
// is bundled with its predecessor, inside the budget it is a single chunk, over it is split and
// anchored. predecessor is null for the chat's first message, which is never bundled.
export function chunkMessage(
	message: Message,
	predecessor: Message | null,
): MessageChunk[] {
	const chunkedMessage: MessageChunk[] = [];

	if (estimateTokenCount(message.text) <= SHORT_MESSAGE_THRESHOLD) {
		if (predecessor !== null) {
			return [bundleShortMessage(message, predecessor)];
		}
	}

	if (needsChunking(message)) {
		const context =
			message.role === "assistant" && predecessor !== null
				? predecessor.text
				: "";

		for (const [i, text] of splitAtSemanticBoundaries(
			message.text,
			MAX_TOKENS_PER_CHUNK,
		).entries()) {
			chunkedMessage.push({
				messageId: message.id,
				chatId: message.chatId,
				chunkIndex: i,
				text: prependContextAnchor(text, context),
				role: message.role,
				timestamp: message.timestamp,
				position: message.position,
				contentHash: message.contentHash,
			});
		}
	} else {
		return [
			{
				messageId: message.id,
				chatId: message.chatId,
				chunkIndex: 0,
				text: message.text,
				role: message.role,
				timestamp: message.timestamp,
				position: message.position,
				contentHash: message.contentHash,
			},
		];
	}

	return chunkedMessage;
}

// commit
