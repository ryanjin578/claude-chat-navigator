import { expect, test } from "vitest";
import {
	cosineSimilarity,
	dotProduct,
	magnitude,
	normalizeVector,
} from "./similarity";

// Floats never land exactly on 1 or 0 after arithmetic, so every score assertion is a distance.
const TOLERANCE = 1e-6;

// 0.5 and its square are exact in float32, so these three are unit-length with no rounding:
// 4 × 0.5² = 1.
const UNIT = new Float32Array([0.5, 0.5, 0.5, 0.5]);
const ORTHOGONAL = new Float32Array([0.5, -0.5, 0.5, -0.5]);
const ANTIPARALLEL = new Float32Array([-0.5, -0.5, -0.5, -0.5]);

test("dotProduct sums the element-wise products", () => {
	const a = new Float32Array([1, 2, 3]);
	const b = new Float32Array([4, 5, 6]);

	// 1·4 + 2·5 + 3·6
	expect(dotProduct(a, b)).toBe(32);
});

test("cosineSimilarity of a unit vector with itself is 1", () => {
	expect(Math.abs(cosineSimilarity(UNIT, UNIT) - 1)).toBeLessThan(TOLERANCE);
});

test("orthogonal unit vectors score 0", () => {
	expect(Math.abs(cosineSimilarity(UNIT, ORTHOGONAL))).toBeLessThan(TOLERANCE);
});

test("antiparallel unit vectors score -1", () => {
	expect(Math.abs(cosineSimilarity(UNIT, ANTIPARALLEL) + 1)).toBeLessThan(
		TOLERANCE,
	);
});

// The assumption guard, and the reason this file exists. cosineSimilarity drops the ‖a‖‖b‖
// denominator because Voyage vectors are unit-length. These two tests pin what that costs: a
// raw vector returns a non-cosine with no error, and normalising first is what buys the
// identity back.
test("a raw vector makes cosineSimilarity return something that is not a cosine", () => {
	const raw = new Float32Array([3, 0, 4]);
	expect(magnitude(raw)).toBe(5);

	// The real cosine of any non-zero vector with itself is 1.
	const trueCosine = dotProduct(raw, raw) / (magnitude(raw) * magnitude(raw));
	expect(Math.abs(trueCosine - 1)).toBeLessThan(TOLERANCE);

	// What we actually get back is the bare dot product — 25, well past the 1.0 ceiling a
	// cosine can never exceed, and past SIMILARITY_THRESHOLD for the wrong reason.
	expect(cosineSimilarity(raw, raw)).toBe(25);
	expect(cosineSimilarity(raw, raw)).toBeGreaterThan(1);
});

test("normalising the same raw vector restores the cosine identity", () => {
	const unit = normalizeVector(new Float32Array([3, 0, 4]));

	expect(Math.abs(magnitude(unit) - 1)).toBeLessThan(TOLERANCE);
	expect(Math.abs(cosineSimilarity(unit, unit) - 1)).toBeLessThan(TOLERANCE);
});

test("magnitude is the Euclidean length", () => {
	expect(magnitude(new Float32Array([3, 4]))).toBe(5);
});

test("normalizeVector scales components without turning the vector", () => {
	const unit = normalizeVector(new Float32Array([3, 4]));

	expect(Math.abs((unit[0] ?? Number.NaN) - 0.6)).toBeLessThan(TOLERANCE);
	expect(Math.abs((unit[1] ?? Number.NaN) - 0.8)).toBeLessThan(TOLERANCE);
});
