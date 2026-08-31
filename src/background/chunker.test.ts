import { expect, test } from "vitest";
import { MAX_TOKENS_PER_CHUNK } from "../shared/constants";
import type { Message } from "../shared/types";
import {
	bundleShortMessage,
	calculateOverlap,
	chunkMessage,
	estimateTokenCount,
	findParagraphBoundaries,
	findSentenceBoundaries,
	needsChunking,
	prependContextAnchor,
	splitAtSemanticBoundaries,
} from "./chunker";

function message(text: string, overrides: Partial<Message> = {}): Message {
	return {
		id: "msg-2",
		chatId: "chat-1",
		role: "assistant",
		text,
		timestamp: 1_700_000_000_000,
		position: 4,
		contentHash: "hash-2",
		...overrides,
	};
}

// ~200 tokens, so a handful of these is over budget and the blank lines give the splitter
// somewhere semantic to cut.
const PARAGRAPH = `${"lorem ipsum dolor sit amet ".repeat(40)}\n\n`;
const LONG_TEXT = PARAGRAPH.repeat(12);

// Over SHORT_MESSAGE_THRESHOLD whether that constant turns out to mean tokens or characters
// (~99 tokens, 396 characters), and well under MAX_TOKENS_PER_CHUNK.
const MEDIUM_TEXT = "the quick brown fox jumps over the lazy dog ".repeat(9);

// A word is at least one token, so word count is a floor the estimate must never fall under —
// undercounting is what produces an oversized batch and a 400 it cannot retry.
test("estimateTokenCount never counts fewer tokens than there are words", () => {
	const text = "the quick brown fox jumps over the lazy dog";

	expect(estimateTokenCount(text)).toBeGreaterThanOrEqual(
		text.split(" ").length,
	);
});

test("estimateTokenCount of an empty string is 0", () => {
	expect(estimateTokenCount("")).toBe(0);
});

// Rounding down would call this 0 and the batcher would treat the text as free.
test("estimateTokenCount of a string shorter than one token is at least 1", () => {
	expect(estimateTokenCount("hi")).toBeGreaterThanOrEqual(1);
});

const TWO_BREAKS = "Alpha beta.\n\nGamma delta.\n\nEpsilon.";

test("findParagraphBoundaries finds one boundary per blank line", () => {
	expect(findParagraphBoundaries(TWO_BREAKS)).toEqual([13, 27]);
});

// splitAtSemanticBoundaries slices at these offsets, so one that landed on either newline would
// leave a blank line clinging to every piece.
test("findParagraphBoundaries offsets mark where the next paragraph starts", () => {
	const boundaries = findParagraphBoundaries(TWO_BREAKS);

	expect(boundaries.map((offset) => TWO_BREAKS.slice(offset))).toEqual([
		"Gamma delta.\n\nEpsilon.",
		"Epsilon.",
	]);
});

// The empty array is what sends splitAtSemanticBoundaries to findSentenceBoundaries.
test("findParagraphBoundaries returns no boundaries when there is no blank line", () => {
	expect(findParagraphBoundaries("One paragraph, no blank line.")).toEqual([]);
});

// A list is single newlines; cutting at one would split it between its items.
test("findParagraphBoundaries does not treat a single newline as a break", () => {
	expect(findParagraphBoundaries("first\nsecond\nthird")).toEqual([]);
});

const FOUR_SENTENCES = "One. Two! Three? Four.";

test("findSentenceBoundaries finds one boundary per . ? and !", () => {
	expect(findSentenceBoundaries(FOUR_SENTENCES)).toEqual([5, 10, 17]);
});

test("findSentenceBoundaries offsets mark where the next sentence starts", () => {
	const boundaries = findSentenceBoundaries(FOUR_SENTENCES);

	expect(boundaries.map((offset) => FOUR_SENTENCES.slice(offset))).toEqual([
		"Two! Three? Four.",
		"Three? Four.",
		"Four.",
	]);
});

// Nothing follows it, so a boundary there would produce an empty final piece.
test("findSentenceBoundaries ignores the mark at the very end of the text", () => {
	expect(findSentenceBoundaries("Done.")).toEqual([]);
});

// The empty array is what drops splitAtSemanticBoundaries to its hard character cut.
test("findSentenceBoundaries returns no boundaries for text without . ? or !", () => {
	expect(findSentenceBoundaries("- first item\n- second item")).toEqual([]);
});

// Accepted noise, not a bug: "e.g." reads as a sentence end and cuts a chunk in an odd place.
// An exception list would be the alternative, and a missed boundary costs more than a spurious
// one — it leaves a piece over budget and drops it to the mid-word character cut.
test("findSentenceBoundaries treats an abbreviation as a sentence end", () => {
	expect(findSentenceBoundaries("See e.g. the file. Done.")).toEqual([9, 19]);
});

// Both finders have to agree on a sentence that also ends a paragraph, or the piece starts
// with a leftover blank line.
test("findSentenceBoundaries clears the whole blank line after a sentence", () => {
	const text = "End of para.\n\nNext para.";

	expect(findSentenceBoundaries(text)).toEqual(findParagraphBoundaries(text));
});

// Paragraphs small enough that several fit one chunk and one fits the overlap budget, unlike
// PARAGRAPH. This is the shape real assistant answers have.
const SHORT_PARAGRAPHS = Array.from(
	{ length: 40 },
	(_, i) => `Paragraph ${i} explains one small idea in a single sentence.`,
).join("\n\n");

// No blank line anywhere, so paragraphs yield nothing and the sentence rung has to carry it.
const ONE_LONG_PARAGRAPH = "This is a sentence that runs on a while. ".repeat(
	60,
);

// Neither a blank line nor a . ? or !, so both finders come back empty and only the character
// cut is left.
const UNBROKEN_TEXT = "x".repeat(5000);

test("splitAtSemanticBoundaries returns text unchanged when it already fits", () => {
	expect(splitAtSemanticBoundaries(MEDIUM_TEXT, MAX_TOKENS_PER_CHUNK)).toEqual([
		MEDIUM_TEXT,
	]);
});

// The budget is a cap, not a limit to stay under — text sitting exactly on it must not be split.
test("splitAtSemanticBoundaries leaves text of exactly maxTokens alone", () => {
	const exact = "a".repeat(MAX_TOKENS_PER_CHUNK * 4);

	expect(estimateTokenCount(exact)).toBe(MAX_TOKENS_PER_CHUNK);
	expect(splitAtSemanticBoundaries(exact, MAX_TOKENS_PER_CHUNK)).toEqual([
		exact,
	]);
});

// LONG_TEXT ends with a blank line, so its last paragraph boundary is text.length itself. Pairing
// that with the end of the text spans no characters, and an empty chunk is a junk vector.
test("splitAtSemanticBoundaries never returns an empty piece", () => {
	for (const piece of splitAtSemanticBoundaries(
		LONG_TEXT,
		MAX_TOKENS_PER_CHUNK,
	)) {
		expect(piece).not.toBe("");
	}
});

// Catches any piece that was mangled, reordered, or joined across a cut it should not have been.
test("splitAtSemanticBoundaries returns pieces verbatim from the source", () => {
	for (const piece of splitAtSemanticBoundaries(
		SHORT_PARAGRAPHS,
		MAX_TOKENS_PER_CHUNK,
	)) {
		expect(SHORT_PARAGRAPHS).toContain(piece);
	}
});

test("splitAtSemanticBoundaries covers the source from first character to last", () => {
	const pieces = splitAtSemanticBoundaries(
		SHORT_PARAGRAPHS,
		MAX_TOKENS_PER_CHUNK,
	);
	const first = pieces[0];
	const last = pieces[pieces.length - 1];

	if (first === undefined || last === undefined) {
		throw new Error("expected at least one piece");
	}

	expect(SHORT_PARAGRAPHS.startsWith(first)).toBe(true);
	expect(SHORT_PARAGRAPHS.endsWith(last)).toBe(true);
});

// The test above only checks the two ends, so a paragraph lost out of the middle slips past it.
test("splitAtSemanticBoundaries leaves no part of the source out of every piece", () => {
	const pieces = splitAtSemanticBoundaries(
		SHORT_PARAGRAPHS,
		MAX_TOKENS_PER_CHUNK,
	);

	for (const paragraph of SHORT_PARAGRAPHS.split("\n\n")) {
		expect(pieces.some((piece) => piece.includes(paragraph))).toBe(true);
	}
});

// At 0 the backward walk repeats nothing and the overlap is wired up but dead; at maxTokens it
// could rewind a whole piece, which is what the start + 1 floor exists to survive.
test("calculateOverlap leaves room to repeat without swallowing a whole piece", () => {
	const overlap = calculateOverlap(MAX_TOKENS_PER_CHUNK);

	expect(overlap).toBeGreaterThan(0);
	expect(overlap).toBeLessThan(MAX_TOKENS_PER_CHUNK);
});

// The paragraph opening the second piece has to appear in the first as well, or nothing was
// repeated and calculateOverlap is wired up but doing nothing.
test("splitAtSemanticBoundaries repeats a whole paragraph across a cut", () => {
	const pieces = splitAtSemanticBoundaries(
		SHORT_PARAGRAPHS,
		MAX_TOKENS_PER_CHUNK,
	);
	const second = pieces[1];

	if (second === undefined) {
		throw new Error("expected more than one piece");
	}

	expect(pieces[0]).toContain(second.slice(0, second.indexOf("\n\n") + 2));
});

test("splitAtSemanticBoundaries falls back to sentence ends with no blank line", () => {
	const pieces = splitAtSemanticBoundaries(
		ONE_LONG_PARAGRAPH,
		MAX_TOKENS_PER_CHUNK,
	);

	expect(pieces.length).toBeGreaterThan(1);
	for (const piece of pieces) {
		expect(estimateTokenCount(piece)).toBeLessThanOrEqual(MAX_TOKENS_PER_CHUNK);
		expect(piece.startsWith("This is")).toBe(true);
	}
});

// The last resort: no boundary of either kind, so pieces are cut on character count and rejoin
// exactly — a blind cut leaves nothing to overlap with.
test("splitAtSemanticBoundaries cuts text that has no boundary at all", () => {
	const pieces = splitAtSemanticBoundaries(UNBROKEN_TEXT, MAX_TOKENS_PER_CHUNK);

	expect(pieces.length).toBeGreaterThan(1);
	for (const piece of pieces) {
		expect(estimateTokenCount(piece)).toBeLessThanOrEqual(MAX_TOKENS_PER_CHUNK);
	}
	expect(pieces.join("")).toBe(UNBROKEN_TEXT);
});

test("splitAtSemanticBoundaries keeps every piece inside the budget", () => {
	const pieces = splitAtSemanticBoundaries(LONG_TEXT, MAX_TOKENS_PER_CHUNK);

	expect(pieces.length).toBeGreaterThan(1);
	for (const piece of pieces) {
		expect(estimateTokenCount(piece)).toBeLessThanOrEqual(MAX_TOKENS_PER_CHUNK);
	}
});

test("chunkMessage copies the message's own fields onto a single chunk", () => {
	const source = message(MEDIUM_TEXT);
	const chunks = chunkMessage(source, null);

	expect(chunks).toHaveLength(1);
	expect(chunks[0]).toMatchObject({
		messageId: source.id,
		chatId: source.chatId,
		chunkIndex: 0,
		role: source.role,
		timestamp: source.timestamp,
		position: source.position,
		contentHash: source.contentHash,
	});
});

test("chunkMessage splits a long message into chunks indexed from 0", () => {
	const source = message(LONG_TEXT);
	const chunks = chunkMessage(source, null);

	expect(chunks.length).toBeGreaterThan(1);
	expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual(
		chunks.map((_, i) => i),
	);
	expect(chunks.every((chunk) => chunk.messageId === source.id)).toBe(true);
});

const PREDECESSOR = message("Which file holds the selectors?", {
	id: "msg-1",
	role: "user",
	position: 3,
	contentHash: "hash-1",
});
const SHORT = message("yes, do that", { role: "user" });

test("chunkMessage bundles a short message with its predecessor", () => {
	const chunks = chunkMessage(SHORT, PREDECESSOR);

	expect(chunks).toHaveLength(1);
	expect(chunks[0]?.text).toBe("yes, do that");
	expect(chunks[0]?.contextPrefix).toContain("Which file holds the selectors?");
});

test("chunkMessage leaves the chat's first message unbundled", () => {
	const chunks = chunkMessage(
		message("yes, do that", { role: "user", position: 0 }),
		null,
	);

	expect(chunks).toHaveLength(1);
	expect(chunks[0]?.text).toBe("yes, do that");
	expect(chunks[0]?.contextPrefix).toBe("");
});

// Get this backwards and every bundled result scrolls the user to the wrong message.
test("a bundled chunk keeps the short message's identity, not the predecessor's", () => {
	const chunk = bundleShortMessage(SHORT, PREDECESSOR);

	expect(chunk.messageId).toBe(SHORT.id);
	expect(chunk.position).toBe(SHORT.position);
	expect(chunk.role).toBe(SHORT.role);
	expect(chunk.contentHash).toBe(SHORT.contentHash);
	expect(chunk.chatId).toBe(SHORT.chatId);
	expect(chunk.timestamp).toBe(SHORT.timestamp);
});

// The budget is a cap, so text sitting exactly on it does not need splitting — the same
// convention splitAtSemanticBoundaries follows.
test("needsChunking is true only for text over the budget", () => {
	const exact = "a".repeat(MAX_TOKENS_PER_CHUNK * 4);

	expect(needsChunking(message(MEDIUM_TEXT))).toBe(false);
	expect(needsChunking(message(exact))).toBe(false);
	expect(needsChunking(message(LONG_TEXT))).toBe(true);
});

// The anchor exists to give a subject to a chunk that has none, so both halves have to survive
// and the context has to lead.
test("prependContextAnchor keeps the chunk text behind the context", () => {
	const anchored = prependContextAnchor(
		"They all live in dom-reader.",
		"Which file holds the selectors?",
	);

	expect(anchored).toContain("They all live in dom-reader.");
	expect(anchored.indexOf("Which file holds the selectors?")).toBeLessThan(
		anchored.indexOf("They all live in dom-reader."),
	);
});

// ASSUMPTION: "cut to a single sentence" means the first one. A long context would otherwise
// crowd out the chunk it introduces.
test("prependContextAnchor uses only the first sentence of the context", () => {
	const anchored = prependContextAnchor(
		"They all live in dom-reader.",
		"Which file holds the selectors? I looked in content. Also check background.",
	);

	expect(anchored).not.toContain("I looked in content");
	expect(anchored).not.toContain("Also check background");
});

// findSentenceBoundaries returns nothing without a . ? or ! followed by whitespace, so the whole
// context is the first sentence. That case is silent today — it works because slice reads the
// missing offset as "to the end of the string".
test("prependContextAnchor uses the whole context when it has no sentence end", () => {
	const anchored = prependContextAnchor(
		"They all live in dom-reader.",
		"which file holds the selectors",
	);

	expect(anchored).toContain("which file holds the selectors");
	expect(anchored).toContain("They all live in dom-reader.");
});

// A long first message and a long user message both arrive with nothing to borrow. Without this
// guard the index fills with chunks introduced by "User asked  Claude responded:".
test("prependContextAnchor returns the chunk unchanged when there is no context", () => {
	expect(prependContextAnchor("They all live in dom-reader.", "")).toBe(
		"They all live in dom-reader.",
	);
});

// A bundle is the only chunk its message produces, so there is nothing to number.
test("a bundled chunk is chunk 0", () => {
	expect(bundleShortMessage(SHORT, PREDECESSOR).chunkIndex).toBe(0);
});

// The predecessor supplies the subject "yes, do that" lacks, so it has to lead the string that is
// actually embedded — contextPrefix and text are separate fields precisely so the card can show
// only the second half.
test("a bundled chunk puts the predecessor's text before the short message's", () => {
	const chunk = bundleShortMessage(SHORT, PREDECESSOR);
	const embedded = chunk.contextPrefix + chunk.text;

	expect(embedded.indexOf(PREDECESSOR.text)).toBeLessThan(
		embedded.indexOf(SHORT.text),
	);
});

// predecessor has no length cap, and a one-line reply after a long answer is the common case.
test("a bundled chunk stays inside the budget when the predecessor is long", () => {
	const chunk = bundleShortMessage(SHORT, message(LONG_TEXT, { id: "msg-1" }));

	expect(
		estimateTokenCount(chunk.contextPrefix + chunk.text),
	).toBeLessThanOrEqual(MAX_TOKENS_PER_CHUNK);
});

// Distinct first and last words, so a test can tell which end of a truncated predecessor survived.
const LONG_PREDECESSOR = `opening-marker ${LONG_TEXT}closing-marker`;

// The predecessor is truncated to fit, not dropped — returning the short message with no context
// is the subject-less vector bundling exists to prevent, and it fails silently. Its end is what
// survives, because that is what "yes, do that" is answering.
test("a bundled chunk keeps the end of a long predecessor and drops its start", () => {
	const chunk = bundleShortMessage(
		SHORT,
		message(LONG_PREDECESSOR, { id: "msg-1" }),
	);

	expect(chunk.contextPrefix).toContain("closing-marker");
	expect(chunk.contextPrefix).not.toContain("opening-marker");
});

// Only the borrowed context may be trimmed to fit — the short message is the thing being indexed,
// and a bundle that drops half of it points the user at text the chunk no longer contains.
test("a bundled chunk keeps the short message's text whole", () => {
	const chunk = bundleShortMessage(SHORT, message(LONG_TEXT, { id: "msg-1" }));

	expect(chunk.text).toBe(SHORT.text);
});

// Bundling is chosen by length, not by whether a predecessor happens to exist. Every other
// chunkMessage test passes a predecessor only alongside a short message, so an implementation
// that bundles whenever predecessor is non-null goes green while mangling every long answer.
test("chunkMessage splits a long message that has a predecessor", () => {
	expect(chunkMessage(message(LONG_TEXT), PREDECESSOR).length).toBeGreaterThan(
		1,
	);
});

// Nothing else asserts the anchor reaches a chunk, so prependContextAnchor could go uncalled and
// the suite would not notice. Chunk 0 is included deliberately: one message's chunks all carry
// the same prefix, so none of them competes in a search from a differently shaped string.
test("chunkMessage anchors every chunk of a long assistant message", () => {
	const chunks = chunkMessage(message(LONG_TEXT), PREDECESSOR);

	for (const chunk of chunks) {
		expect(
			chunk.contextPrefix.startsWith(
				"User asked Which file holds the selectors?",
			),
		).toBe(true);
	}
});

// "Claude responded:" in front of the user's own words is backwards, and a long user message is
// a pasted stack trace that gains nothing from an anchor anyway.
test("chunkMessage does not anchor a long user message", () => {
	const chunks = chunkMessage(
		message(LONG_TEXT, { role: "user" }),
		PREDECESSOR,
	);

	expect(chunks.length).toBeGreaterThan(1);
	for (const chunk of chunks) {
		expect(chunk.contextPrefix).toBe("");
	}
});

// The most common message in a chat: past the bundling threshold, inside the chunking budget. It
// is the one path that must hand the text through untouched, and toMatchObject skips text.
test("chunkMessage leaves a mid-length message's text untouched", () => {
	const chunks = chunkMessage(message(MEDIUM_TEXT), PREDECESSOR);

	expect(chunks).toHaveLength(1);
	expect(chunks[0]?.text).toBe(MEDIUM_TEXT);
	expect(chunks[0]?.contextPrefix).toBe("");
});
