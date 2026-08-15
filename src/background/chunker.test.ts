import { expect, test } from "vitest";
import { MAX_TOKENS_PER_CHUNK } from "../shared/constants";
import type { Message } from "../shared/types";
import {
	bundleShortMessage,
	chunkMessage,
	estimateTokenCount,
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

const CODE_BLOCK = "```python\ndef greet(name):\n    return f'hi {name}'\n```";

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

test("splitAtSemanticBoundaries returns text unchanged when it already fits", () => {
	expect(splitAtSemanticBoundaries(MEDIUM_TEXT, MAX_TOKENS_PER_CHUNK)).toEqual([
		MEDIUM_TEXT,
	]);
});

test("splitAtSemanticBoundaries keeps every piece inside the budget", () => {
	const pieces = splitAtSemanticBoundaries(LONG_TEXT, MAX_TOKENS_PER_CHUNK);

	expect(pieces.length).toBeGreaterThan(1);
	for (const piece of pieces) {
		expect(estimateTokenCount(piece)).toBeLessThanOrEqual(MAX_TOKENS_PER_CHUNK);
	}
});

// Written per-piece rather than as a count, since overlap may legitimately repeat the block.
test("splitAtSemanticBoundaries never cuts a fenced block in half", () => {
	const text = `${PARAGRAPH}${CODE_BLOCK}\n\n${PARAGRAPH}`;

	for (const piece of splitAtSemanticBoundaries(text, MAX_TOKENS_PER_CHUNK)) {
		if (piece.includes("def greet")) {
			expect(piece).toContain(CODE_BLOCK);
		}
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

test("chunkMessage bundles a short message with its predecessor", () => {
	const predecessor = message("Which file holds the selectors?", {
		id: "msg-1",
		role: "user",
		position: 3,
		contentHash: "hash-1",
	});
	const chunks = chunkMessage(
		message("yes, do that", { role: "user" }),
		predecessor,
	);

	expect(chunks).toHaveLength(1);
	expect(chunks[0]?.text).toContain("yes, do that");
	expect(chunks[0]?.text).toContain("Which file holds the selectors?");
});

test("chunkMessage leaves the chat's first message unbundled", () => {
	const chunks = chunkMessage(
		message("yes, do that", { role: "user", position: 0 }),
		null,
	);

	expect(chunks).toHaveLength(1);
	expect(chunks[0]?.text).toBe("yes, do that");
});

// Get this backwards and every bundled result scrolls the user to the wrong message.
test("a bundled chunk keeps the short message's identity, not the predecessor's", () => {
	const predecessor = message("Which file holds the selectors?", {
		id: "msg-1",
		role: "user",
		position: 3,
		contentHash: "hash-1",
	});
	const short = message("yes, do that", { role: "user" });
	const chunk = bundleShortMessage(short, predecessor);

	expect(chunk.messageId).toBe(short.id);
	expect(chunk.position).toBe(short.position);
	expect(chunk.role).toBe(short.role);
	expect(chunk.contentHash).toBe(short.contentHash);
});
