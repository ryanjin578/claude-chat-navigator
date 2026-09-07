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

// Approximate tokens from character length at ~4 chars per token, rounded up so an undercount
// cannot let an over-budget chunk or batch through.
export function estimateTokenCount(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

// Offsets where the text after each blank line begins — the preferred cut, one paragraph being one
// thought.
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

// Offsets one past a sentence-ending . ? or !, the fallback cut when one paragraph is over budget
// by itself.
export function findSentenceBoundaries(text: string): number[] {
	return [...text.matchAll(/[.?!]\s+/g)].map(
		(match) => match.index + match[0].length,
	);
}

// Tokens repeated from the end of one piece at the start of the next, so a thought running across a
// cut is embedded whole in the second.
export function calculateOverlap(maxTokens: number): number {
	return Math.floor(maxTokens * CHUNK_OVERLAP_RATIO);
}

// The text lying between consecutive boundaries, with both ends of the text supplied here since the
// finders give breaks only.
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

// Splits text into pieces each inside maxTokens, overlapping by whole paragraphs or sentences; the
// character cut is the last resort and the only one that can sever a word.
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

// One chunk out of two messages: the short message as its text, the predecessor's tail as its
// contextPrefix, because "yes, do that" has no subject to embed alone.
export function bundleShortMessage(
	message: Message,
	predecessor: Message,
): MessageChunk {
	const room =
		MAX_TOKENS_PER_CHUNK * CHARS_PER_TOKEN -
		message.text.length -
		BLANK_LINE.length;

	const borrowedContext = `${predecessor.text.slice(-room)}${BLANK_LINE}`;

	return {
		messageId: message.id,
		chatId: message.chatId,
		chunkIndex: 0,
		text: message.text,
		contextPrefix: borrowedContext,
		role: message.role,
		timestamp: message.timestamp,
		position: message.position,
		contentHash: message.contentHash,
	};
}

// True when the message is over MAX_TOKENS_PER_CHUNK, assuming cleanText has run — filler counted
// here would split a message that fits.
export function needsChunking(message: Message): boolean {
	return estimateTokenCount(message.text) > MAX_TOKENS_PER_CHUNK;
}

// chunkText behind a "User asked <context>. Claude responded:" prefix, context cut to one sentence
// so the anchor cannot crowd out the chunk it introduces.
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

// Entry point: one message in, the chunks that get embedded out — bundled with its predecessor
// under SHORT_MESSAGE_THRESHOLD, split and anchored over MAX_TOKENS_PER_CHUNK, one chunk between.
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
		const contextPrefix = prependContextAnchor("", context);

		for (const [i, text] of splitAtSemanticBoundaries(
			message.text,
			MAX_TOKENS_PER_CHUNK,
		).entries()) {
			chunkedMessage.push({
				messageId: message.id,
				chatId: message.chatId,
				chunkIndex: i,
				text,
				contextPrefix,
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
				contextPrefix: "",
				role: message.role,
				timestamp: message.timestamp,
				position: message.position,
				contentHash: message.contentHash,
			},
		];
	}

	return chunkedMessage;
}
