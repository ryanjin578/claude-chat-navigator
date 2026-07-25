import { expect, test } from "vitest";
import { computeHash } from "./hash";

test("is deterministic across calls", () => {
	expect(computeHash("the quick brown fox")).toBe(
		computeHash("the quick brown fox"),
	);
});

test("changes when the text changes", () => {
	expect(computeHash("the quick brown fox")).not.toBe(
		computeHash("the quick brown fix"),
	);
});

test("is sensitive to trailing whitespace", () => {
	expect(computeHash("edited")).not.toBe(computeHash("edited "));
});
