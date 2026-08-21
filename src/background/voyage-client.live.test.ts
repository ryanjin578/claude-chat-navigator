import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	EMBEDDING_DIM,
	VOYAGE_API_URL,
	VOYAGE_MODEL,
} from "../shared/constants";
import { setApiKey } from "./settings";
import { cosineSimilarity } from "./similarity";
import {
	buildRequestHeaders,
	embedDocuments,
	embedQuery,
	rerank,
	validateApiKey,
} from "./voyage-client";

// The one file in the suite that talks to the real Voyage API, and the only way to catch a wire
// contract that drifted: the mocked tests next door prove the shapes agree with each other, not
// that Voyage agrees with them. Every test is skipped unless VOYAGE_API_KEY is in the environment,
// so `npm test` stays offline and free by default. Run it deliberately after a voyage-client change.
// SECURITY: the key is read from the environment only — never a literal here, never logged, and
// no raw response body is printed, since one carries the embedding of whatever was sent.

// tsconfig pins types to ["chrome"] so that Node globals stay invisible to shipped extension code.
// This is the only file that needs one, so it declares the sliver it reads instead of the project
// taking on @types/node.
declare const process: { env: Record<string, string | undefined> };

const LIVE_KEY = process.env.VOYAGE_API_KEY ?? "";
const live = test.skipIf(LIVE_KEY === "");

// Pacing exists only for the free tier's 3 RPM, and 45_000 is the value a free key needs. The hook
// paces tests, not requests, and two tests make two calls each — so the same gap is applied inside
// those as well, or four requests land in one 60s window (2026-08-20: four 429s, and Voyage sends
// no Retry-After to recover with). 0 is correct on a paid key: limits attach to the organization
// rather than the key, so a replacement key keeps them.
const PACE_MS = 0;
const HOOK_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 90_000;

// A dimension that is not EMBEDDING_DIM and not Voyage's 1024 default — the difference is the whole
// point of the output_dimension test below.
const PROBE_DIM = 512;

// The minimum chrome.storage surface getApiKey and setApiKey touch, so embedDocuments and embedQuery
// can read a key while Node has no chrome global. Deliberately not the fuller fake in
// voyage-client.test.ts: copying that would be its third home, and it does not have a shared one yet.
function installStorageFake(): void {
	const stored = new Map<string, unknown>();

	(globalThis as { chrome?: unknown }).chrome = {
		storage: {
			local: {
				async get(key: string): Promise<Record<string, unknown>> {
					return stored.has(key) ? { [key]: stored.get(key) } : {};
				},
				async set(items: Record<string, unknown>): Promise<void> {
					for (const [name, value] of Object.entries(items)) {
						stored.set(name, value);
					}
				},
			},
		},
	};
}

// The length of the first vector in a raw embeddings body. parseEmbeddingResponse cannot stand in
// here: it rejects any vector that is not EMBEDDING_DIM long, which is exactly what the
// output_dimension test asks Voyage to return.
function firstVectorLength(body: unknown): number {
	if (typeof body !== "object" || body === null || !("data" in body)) {
		throw new Error("embeddings body carried no data field");
	}

	const data = body.data;
	if (!Array.isArray(data)) throw new Error("embeddings data was not an array");

	const first: unknown = data[0];
	if (typeof first !== "object" || first === null || !("embedding" in first)) {
		throw new Error("embeddings data held no first embedding");
	}

	const vector = first.embedding;
	if (!Array.isArray(vector)) throw new Error("embedding was not an array");

	return vector.length;
}

function magnitudeOf(vector: Float32Array): number {
	let sumOfSquares = 0;
	for (const component of vector) sumOfSquares += component * component;

	return Math.sqrt(sumOfSquares);
}

let hasRunOnce = false;

beforeEach(async () => {
	if (LIVE_KEY === "") return;

	installStorageFake();
	await setApiKey(LIVE_KEY);

	if (hasRunOnce) await new Promise((resolve) => setTimeout(resolve, PACE_MS));
	hasRunOnce = true;
}, HOOK_TIMEOUT_MS);

afterEach(() => {
	vi.restoreAllMocks();
});

live(
	"Voyage accepts the real key",
	async () => {
		expect(await validateApiKey(LIVE_KEY)).toBe(true);
	},
	TEST_TIMEOUT_MS,
);

// The live half of the 401 mapping: proves a real rejection becomes false rather than a throw, and
// that a terminal error is not retried against a rate limit that has no room to spare.
live(
	"a wrong key is rejected after exactly one request",
	async () => {
		const fetchCalls = vi.spyOn(globalThis, "fetch");

		expect(await validateApiKey("pa-not-a-key")).toBe(false);
		expect(fetchCalls).toHaveBeenCalledTimes(1);
	},
	TEST_TIMEOUT_MS,
);

// Invariant 3 in docs/voyage-integration.md, checked against the API rather than a fixture: if
// Voyage ever stops returning unit vectors, every cosine score silently changes meaning and the
// dot-product shortcut in similarity.ts becomes wrong.
live(
	"a document embedding is EMBEDDING_DIM long and unit length",
	async () => {
		const vectors = await embedDocuments(["how do I cancel my subscription"]);
		const vector = vectors[0];

		if (vector === undefined)
			throw new Error("embedDocuments returned nothing");

		expect(vector.length).toBe(EMBEDDING_DIM);
		expect(Math.abs(magnitudeOf(vector) - 1)).toBeLessThan(1e-3);
	},
	TEST_TIMEOUT_MS,
);

// The only check that can catch a wrong output_dimension field name. At EMBEDDING_DIM a wrong name
// is invisible, because Voyage's own default is 1024 too — asking for PROBE_DIM is what makes a
// name it ignores fail. The mocked suite pins our builder to this same field name, so the two
// together are what verify the ASSUMPTION in buildEmbeddingPayload. The inline fetch is deliberate:
// postToVoyage is module-private, and this is dev-only code posting to the one allowed host.
live(
	"Voyage honours the output_dimension field",
	async () => {
		const response = await fetch(`${VOYAGE_API_URL}/embeddings`, {
			method: "POST",
			headers: buildRequestHeaders(LIVE_KEY),
			body: JSON.stringify({
				input: ["dimension probe"],
				model: VOYAGE_MODEL,
				input_type: "document",
				output_dimension: PROBE_DIM,
			}),
		});

		expect(response.status).toBe(200);
		expect(firstVectorLength(await response.json())).toBe(PROBE_DIM);
	},
	TEST_TIMEOUT_MS,
);

// The input_type asymmetry is the one failure in voyage-client that is silent everywhere else: the
// wrong type still returns a valid vector, and only retrieval quality quietly drops. Identical
// vectors for the same text mean the field never reached the model.
live(
	"document and query embeddings of the same text differ",
	async () => {
		const text = "how do I cancel my subscription";

		const documentVectors = await embedDocuments([text]);
		const documentVector = documentVectors[0];

		if (documentVector === undefined) {
			throw new Error("embedDocuments returned nothing");
		}

		await new Promise((resolve) => setTimeout(resolve, PACE_MS));

		const queryVector = await embedQuery(text);

		expect(Array.from(documentVector)).not.toEqual(Array.from(queryVector));
	},
	TEST_TIMEOUT_MS,
);

// parseEmbeddingResponse keys each vector off the response's index rather than arrival order, and
// every other probe here sends a single text, which cannot exercise that at all. Two texts with the
// query matching the second one: if Voyage ever returned entries in an order that did not match
// their index, the filler's vector would land at position 1 and score as the closer match. The one
// silent failure in this module — a mismatch stores every chunk under a neighbour's meaning and
// raises nothing.
live(
	"a multi-text embedding keeps each vector paired to its own text",
	async () => {
		const filler = "The weather in Toronto is cold through January.";
		const text = "how do I cancel my subscription";

		const documentVectors = await embedDocuments([filler, text]);
		const fillerVector = documentVectors[0];
		const documentVector = documentVectors[1];

		if (fillerVector === undefined || documentVector === undefined) {
			throw new Error("embedDocuments returned fewer vectors than texts");
		}

		await new Promise((resolve) => setTimeout(resolve, PACE_MS));

		const queryVector = await embedQuery(text);

		expect(cosineSimilarity(documentVector, queryVector)).toBeGreaterThan(
			cosineSimilarity(fillerVector, queryVector),
		);
	},
	TEST_TIMEOUT_MS,
);

// Pins the three things option A made rerank responsible for: indices that point into the
// candidates it was handed, array order that is already rank order, and a reranker that genuinely
// reorders rather than echoing the input.
live(
	"rerank returns in-bounds indices in relevance order",
	async () => {
		const candidates = [
			"The weather in Toronto is cold through January.",
			"To cancel your subscription, open billing settings and choose Cancel.",
		];

		const results = await rerank("how do I cancel my subscription", candidates);

		expect(results.length).toBeGreaterThan(0);

		for (const result of results) {
			expect(result.index).toBeGreaterThanOrEqual(0);
			expect(result.index).toBeLessThan(candidates.length);
		}

		const scores = results.map((result) => result.score);
		expect([...scores].sort((a, b) => b - a)).toEqual(scores);

		const best = results[0];
		if (best === undefined) throw new Error("rerank returned no results");

		expect(best.index).toBe(1);
	},
	TEST_TIMEOUT_MS,
);
