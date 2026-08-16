import type { Message, MessageChunk } from "../shared/types";

// Turns a message into the units that actually get embedded. Everything downstream — the
// batcher, the vectors, the records in IndexedDB — counts chunks, never messages.

const CHARS_PER_TOKEN = 4;

// Approximate token count for a string, from its length in characters — roughly four per token.
// Callers only ever compare it against a budget (MAX_TOKENS_PER_CHUNK, the batcher's per-request
// cap), so it rounds up: a count under the true one lets an over-budget chunk or batch through.
export function estimateTokenCount(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

// commit

// Character offsets of the blank lines between paragraphs — the preferred cut, since one
// paragraph is one thought. Each offset is the index where the text after the blank line begins,
// the same convention findSentenceBoundaries uses.
export function findParagraphBoundaries(text: string): number[] {
	throw new Error("not implemented");
}

// Character offsets one past a sentence-ending . ? or !, same convention as
// findParagraphBoundaries. The fallback cut when a single paragraph is over budget by itself.
export function findSentenceBoundaries(text: string): number[] {
	throw new Error("not implemented");
}

// How many tokens from the end of one piece splitAtSemanticBoundaries repeats at the start of the
// next, derived from maxTokens and CHUNK_OVERLAP_RATIO. Without the repeat, a sentence the split
// cuts in half lands whole in neither piece and matches neither.
export function calculateOverlap(maxTokens: number): number {
	throw new Error("not implemented");
}

// Splits text into pieces each inside maxTokens, returning [text] unchanged when it already fits.
// Budgets are tokens but boundaries are character offsets: measure each candidate piece with
// estimateTokenCount, never convert a token count back into an offset. Overlap repeats whole
// pieces. A stretch with no boundary inside it is cut at maxTokens * 4 characters, the last resort.
export function splitAtSemanticBoundaries(
	text: string,
	maxTokens: number,
): string[] {
	throw new Error("not implemented");
}

// commit

// One chunk out of two messages: the predecessor's text, then the short one's, because "yes, do
// that" has no subject to embed alone. Every other field is the short message's own — a result
// jumps to the message the user actually sent, not to the one before it.
export function bundleShortMessage(
	message: Message,
	predecessor: Message,
): MessageChunk {
	throw new Error("not implemented");
}

// commit

// True when the message's text is over MAX_TOKENS_PER_CHUNK, which is chunkMessage's signal to
// split it. Assumes cleanText has run — filler counted here would split a message that fits.
export function needsChunking(message: Message): boolean {
	throw new Error("not implemented");
}

// Returns chunkText behind a "User asked <context>. Claude responded:" prefix. Chunk 3 of an
// answer carries no subject of its own; the anchor supplies one. context is cut to a single
// sentence so the anchor cannot crowd out the chunk it introduces.
export function prependContextAnchor(
	chunkText: string,
	context: string,
): string {
	throw new Error("not implemented");
}

// The entry point: one message in, the chunks that get embedded out, chunkIndex counting from 0
// and every other field copied off the message. Three outcomes — under SHORT_MESSAGE_THRESHOLD it
// is bundled with its predecessor, inside the budget it is a single chunk, over it is split and
// anchored. predecessor is null for the chat's first message, which is never bundled.
export function chunkMessage(
	message: Message,
	predecessor: Message | null,
): MessageChunk[] {
	throw new Error("not implemented");
}

// commit
