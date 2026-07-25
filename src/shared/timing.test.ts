import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { debounce, throttle } from "./timing";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

test("debounce collapses a burst into one trailing call", () => {
	const fn = vi.fn();
	const debounced = debounce(fn, 100);

	debounced();
	debounced();
	debounced();
	expect(fn).not.toHaveBeenCalled();

	vi.advanceTimersByTime(100);
	expect(fn).toHaveBeenCalledTimes(1);
});

test("debounce forwards the latest arguments", () => {
	const fn = vi.fn();
	const debounced = debounce(fn, 100);

	debounced("first");
	debounced("second");
	vi.advanceTimersByTime(100);

	expect(fn).toHaveBeenCalledWith("second");
});

test("throttle runs on the leading edge and skips the rest of the window", () => {
	const fn = vi.fn();
	const throttled = throttle(fn, 100);

	throttled();
	throttled();
	throttled();
	expect(fn).toHaveBeenCalledTimes(1);
});

test("throttle runs again once the window has elapsed", () => {
	const fn = vi.fn();
	const throttled = throttle(fn, 100);

	throttled();
	vi.advanceTimersByTime(100);
	throttled();

	expect(fn).toHaveBeenCalledTimes(2);
});
