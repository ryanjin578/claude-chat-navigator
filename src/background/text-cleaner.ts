// Strips packaging off message text so what gets embedded is what the message means.
// Runs before chunker.ts; pure string in, string out.

// Anchored to the start of a line — an unanchored match would cut "great question" out of a
// real sentence.
const fillerPhrasePatterns: readonly RegExp[] = [];

// True only when a pattern consumes the whole string, not when one appears inside it.
export function isFillerPhrase(text: string): boolean {
	throw new Error("not implemented");
}

// Filler opens most assistant messages, so leaving it in pulls their embeddings together.
export function stripFillerPhrases(text: string): string {
	throw new Error("not implemented");
}

// Runs after stripFillerPhrases, which leaves a blank line wherever it removed a phrase.
export function normalizeWhitespace(text: string): string {
	throw new Error("not implemented");
}

// Code is masked because normalizeWhitespace would flatten indentation that carries meaning.
export function preserveCodeBlocks(text: string): {
	masked: string;
	blocks: string[];
} {
	throw new Error("not implemented");
}

// Placeholders carry the array index, so each block returns to where it came from.
export function restoreCodeBlocks(masked: string, blocks: string[]): string {
	throw new Error("not implemented");
}

// Order is load-bearing: preserve, strip, normalise, restore.
export function cleanText(text: string): string {
	throw new Error("not implemented");
}
