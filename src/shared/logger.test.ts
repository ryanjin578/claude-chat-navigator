import { afterEach, expect, test } from "vitest";
import {
	formatLogEntry,
	scrubSensitiveData,
	setVerbosity,
	shouldLog,
} from "./logger";

const PLANTED_KEY = `pa-${"A1b2C3d4".repeat(5)}`;
const PLANTED_TEXT = "how do I get the observer to stop firing mid-stream";

afterEach(() => {
	setVerbosity("info");
});

test("drops raw message text passed under an unlisted key", () => {
	const scrubbed = scrubSensitiveData({ text: PLANTED_TEXT });

	expect(JSON.stringify(scrubbed)).not.toContain(PLANTED_TEXT);
});

test("drops raw message text nested inside an allowlisted key", () => {
	const scrubbed = scrubSensitiveData({ phase: { query: PLANTED_TEXT } });

	expect(JSON.stringify(scrubbed)).not.toContain(PLANTED_TEXT);
});

test("redacts an api key even inside an allowlisted value", () => {
	const scrubbed = scrubSensitiveData({
		errorName: `request failed for ${PLANTED_KEY}`,
	});

	expect(JSON.stringify(scrubbed)).not.toContain(PLANTED_KEY);
});

test("redacts an api key nested in an array", () => {
	const scrubbed = scrubSensitiveData({ phase: [PLANTED_KEY] });

	expect(JSON.stringify(scrubbed)).not.toContain(PLANTED_KEY);
});

test("keeps allowlisted diagnostic values intact", () => {
	const scrubbed = scrubSensitiveData({ chunkCount: 12, durationMs: 340 });

	expect(scrubbed).toEqual({ chunkCount: 12, durationMs: 340 });
});

test("formatLogEntry redacts an api key for direct callers", () => {
	const entry = formatLogEntry("error", `request failed for ${PLANTED_KEY}`);

	expect(entry).not.toContain(PLANTED_KEY);
});

test("shouldLog respects the configured verbosity", () => {
	setVerbosity("warn");

	expect(shouldLog("debug")).toBe(false);
	expect(shouldLog("error")).toBe(true);
});

test("shouldLog never silently drops an unrecognised level", () => {
	setVerbosity("error");

	expect(shouldLog("trace")).toBe(true);
});

test("setVerbosity ignores an unrecognised level", () => {
	setVerbosity("warn");
	setVerbosity("nonsense");

	expect(shouldLog("debug")).toBe(false);
});
