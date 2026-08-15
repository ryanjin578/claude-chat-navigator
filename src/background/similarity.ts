// Pure vector math

/**
 * Multiplies two Float32Arrays element-wise and sums the products.
 * The length guard is an assertion, not validation — no type can prove two vectors match.
 * Stale records under an old EMBEDDING_DIM are caught at the IndexedDB read, not here.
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
 * ASSUMPTION: both inputs are unit-length, so the ‖a‖ ‖b‖ denominator is 1 and cosine
 * reduces to the dot product. A raw vector returns a non-cosine — possibly >1 — with no
 * error, silently corrupting every SIMILARITY_THRESHOLD comparison downstream.
 */
export function cosineSimilarity(
	vecA: Float32Array,
	vecB: Float32Array,
): number {
	return dotProduct(vecA, vecB);
}

/**
 * Euclidean length of a vector: the square root of the sum of its squared components.
 * Off the hot path — this exists for normalizeVector and for the dev/eval norm check
 * (|‖v‖ − 1| < 1e-3) that guards the assumption above.
 */
export function magnitude(vec: Float32Array): number {
	let sum = 0;

	for (const component of vec) {
		sum += component ** 2;
	}

	return Math.sqrt(sum);
}

/**
 * Returns a new unit-length vector pointing the same direction as `vec`.
 * A zero vector has no direction, so it throws rather than dividing to NaN — v1 vectors
 * come from Voyage and are never zero, so this only fires on a caller bug.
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
