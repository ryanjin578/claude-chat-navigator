import { expect, test } from "vitest";
import {
	cleanText,
	normalizeWhitespace,
	preserveCodeBlocks,
	restoreCodeBlocks,
	stripFillerPhrases,
} from "./text-cleaner";

// Four-space indentation is the point: in Python it is the difference between a return
// inside the function and one after it.
const CODE_BLOCK = "```python\ndef greet(name):\n    return f'hi {name}'\n```";

test("normalizeWhitespace collapses runs of spaces and trims the ends", () => {
	expect(normalizeWhitespace("  hello    world  ")).toBe("hello world");
});

test("normalizeWhitespace normalises line endings", () => {
	expect(normalizeWhitespace("one\r\ntwo")).toBe("one\ntwo");
});

// The contract chunker depends on, and the one the two tests above do not reach: an
// implementation that collapses every whitespace run to a single character passes both of them
// while erasing every paragraph boundary in the message.
test("normalizeWhitespace preserves paragraph breaks", () => {
	expect(normalizeWhitespace("first\n\nsecond")).toBe("first\n\nsecond");
});

// Line-ending normalisation runs straight across a blank line, where treating the four characters
// as one run merges two paragraphs into one.
test("normalizeWhitespace keeps a paragraph break written as CRLF", () => {
	expect(normalizeWhitespace("first\r\n\r\nsecond")).toBe("first\n\nsecond");
});

test("normalizeWhitespace collapses tabs like spaces", () => {
	expect(normalizeWhitespace("hello\t\tworld")).toBe("hello world");
});

// stripFillerPhrases returns "" for an all-filler message, so empty and whitespace-only are both
// shapes that genuinely arrive here.
test("normalizeWhitespace returns empty for input with no content", () => {
	expect(normalizeWhitespace("")).toBe("");
	expect(normalizeWhitespace("  \n\n  ")).toBe("");
});

// A non-breaking space and an ordinary space look identical but are different characters, so a
// message carrying one hashes differently and gets re-embedded as though it had changed.
test("normalizeWhitespace treats a non-breaking space as a space", () => {
	expect(normalizeWhitespace("hello\u00a0world")).toBe("hello world");
});

test("normalizeWhitespace collapses more than two newlines to a paragraph break", () => {
	expect(normalizeWhitespace("first\n\n\n\nsecond")).toBe("first\n\nsecond");
});

test("normalizeWhitespace removes spaces at the end of a line", () => {
	expect(normalizeWhitespace("first   \nsecond")).toBe("first\nsecond");
});

// Blank lines built from spaces, which is what DOM-extracted text actually contains. Removing the
// trailing spaces is what creates the run of newlines the next rule collapses, so swapping those
// two rules leaves a three-newline gap here and nowhere else.
test("normalizeWhitespace collapses blank lines that contain spaces", () => {
	expect(normalizeWhitespace("first\n   \n   \nsecond")).toBe(
		"first\n\nsecond",
	);
});

test("stripFillerPhrases removes an opening filler phrase", () => {
	expect(stripFillerPhrases("Great question! The answer is 42.")).toBe(
		"The answer is 42.",
	);
});

// The failure that matters. A pattern loose enough to match mid-sentence changes what the
// message says, and nothing downstream can tell it happened.
test("stripFillerPhrases leaves a real sentence built from the same words", () => {
	const sentence = "That was a great question to ask the interviewer.";

	expect(stripFillerPhrases(sentence)).toBe(sentence);
});

// "My apologies" sits later in the pattern array than "You're absolutely right", so one sweep in
// array order strips the first and leaves the second behind. Only repeating until nothing changes
// catches both.
test("stripFillerPhrases removes stacked phrases regardless of pattern order", () => {
	expect(
		stripFillerPhrases(
			"My apologies. You're absolutely right, the threshold is 0.7.",
		),
	).toBe("the threshold is 0.7.");
});

// An all-filler message strips to nothing, and empty is the signal processQueue drops it on. The
// phrases that could be a whole real answer ("Sure.", "Absolutely.") are kept out of the pattern
// list instead, so nothing meaningful reaches this branch.
test("stripFillerPhrases strips an all-filler message to empty", () => {
	expect(stripFillerPhrases("Great question!")).toBe("");
});

test("preserveCodeBlocks and restoreCodeBlocks round-trip unchanged", () => {
	const original = `before\n\n${CODE_BLOCK}\n\nafter`;
	const { masked, blocks } = preserveCodeBlocks(original);

	expect(masked).not.toContain("def greet");
	expect(blocks).toContain(CODE_BLOCK);
	expect(restoreCodeBlocks(masked, blocks)).toBe(original);
});

test("cleanText returns code byte-identical while cleaning the prose around it", () => {
	const cleaned = cleanText(`Great question! Here it is:\n\n${CODE_BLOCK}`);

	expect(cleaned).toContain(CODE_BLOCK);
	expect(cleaned).not.toContain("Great question!");
});
