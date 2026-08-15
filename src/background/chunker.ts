import type { Message, MessageChunk } from "../shared/types";

// Turns a message into the units that actually get embedded. Everything downstream — the
// batcher, the vectors, the records in IndexedDB — counts chunks, never messages.

// Rounds up: an underestimate becomes a 400 the batch cannot retry its way out of.
export function estimateTokenCount(text: string): number {
	throw new Error("not implemented");
}

// commit

// Code is kept whole rather than cut at a sentence break that means nothing inside a function.
export function isCodeBlock(text: string): boolean {
	throw new Error("not implemented");
}

// Character offsets in open/close pairs — ranges not to cut inside, not split points.
export function findCodeBlockBoundaries(text: string): number[] {
	throw new Error("not implemented");
}

// Character offsets of the blank-line breaks. The preferred cut: one paragraph, one thought.
export function findParagraphBoundaries(text: string): number[] {
	throw new Error("not implemented");
}

// Character offsets of the sentence ends. The fallback when a paragraph is over budget alone.
export function findSentenceBoundaries(text: string): number[] {
	throw new Error("not implemented");
}

// In tokens. The repeat keeps a sentence straddling a split findable in both pieces.
export function calculateOverlap(maxTokens: number): number {
	throw new Error("not implemented");
}

// Budgets are tokens but boundaries are character offsets: measure each piece with
// estimateTokenCount, never map a token count back to an offset. Overlap repeats whole pieces.
// A piece with no boundary in it (a long code block) hard-cuts at maxTokens * 4 characters.
export function splitAtSemanticBoundaries(
	text: string,
	maxTokens: number,
): string[] {
	throw new Error("not implemented");
}

// commit

// "yes, do that" has nothing to embed alone. Keeps the short message's id and position, since
// that is where a result jumps to.
export function bundleShortMessage(
	message: Message,
	predecessor: Message,
): MessageChunk {
	throw new Error("not implemented");
}

// commit

// Assumes cleanText has run — filler counted here would split a message that fits.
export function needsChunking(message: Message): boolean {
	throw new Error("not implemented");
}

// Chunk 3 of an answer carries no subject; the anchor supplies one. Cap context to one sentence.
export function prependContextAnchor(
	chunkText: string,
	context: string,
): string {
	throw new Error("not implemented");
}

// predecessor is null for the chat's first message.
export function chunkMessage(
	message: Message,
	predecessor: Message | null,
): MessageChunk[] {
	throw new Error("not implemented");
}

// commit
