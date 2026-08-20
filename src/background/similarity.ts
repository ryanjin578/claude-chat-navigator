// Pure vector math

/**
 * Sum of the element-wise products. Length check is an assertion, not validation — no type can
 * prove two vectors match. Stale EMBEDDING_DIM records are dropped at the IndexedDB read, not here.
 */
export function dotProduct(vecA: Float32Array, vecB: Float32Array): number {
	if (vecA.length !== vecB.length) {
		throw new Error(
			`dotProduct: length mismatch (${vecA.length} vs ${vecB.length})`,
		);
	}

	let sum = 0;

	for (const [i, a] of vecA.entries()) {
		const b = vecB[i];
		if (b === undefined) {
			throw new Error(`dotProduct: vecB[${i}] missing despite equal lengths`);
		}
		sum += a * b;
	}

	return sum;
}

/**
 * ASSUMPTION: both inputs are unit-length, so the ‖a‖ ‖b‖ denominator is 1 and cosine reduces to
 * the dot product. A raw vector returns a non-cosine — possibly >1 — silently, corrupting every
 * SIMILARITY_THRESHOLD comparison downstream.
 */
export function cosineSimilarity(
	vecA: Float32Array,
	vecB: Float32Array,
): number {
	return dotProduct(vecA, vecB);
}

/**
 * Euclidean length. Off the hot path — for normalizeVector and the dev/eval norm check
 * (|‖v‖ − 1| < 1e-3) guarding the assumption above.
 */
export function magnitude(vec: Float32Array): number {
	let sum = 0;

	for (const component of vec) {
		sum += component ** 2;
	}

	return Math.sqrt(sum);
}

/**
 * New unit-length vector, same direction as `vec`. Throws on a zero vector rather than dividing
 * to NaN — Voyage vectors are never zero, so that only fires on a caller bug.
 */
export function normalizeVector(vec: Float32Array): Float32Array {
	const mag = magnitude(vec);

	if (mag === 0) {
		throw new Error("normalizeVector: zero vector has no direction");
	}

	const normalized = new Float32Array(vec.length);

	for (const [i, component] of vec.entries()) {
		normalized[i] = component / mag;
	}

	return normalized;
}
