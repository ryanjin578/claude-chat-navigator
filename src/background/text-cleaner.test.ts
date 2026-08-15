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
