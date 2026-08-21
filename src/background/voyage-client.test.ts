import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	EMBEDDING_DIM,
	VOYAGE_API_URL,
	VOYAGE_MODEL,
	VOYAGE_RERANK_MODEL,
} from "../shared/constants";
import {
	ApiKeyError,
	EmbeddingError,
	NetworkError,
	RateLimitError,
} from "../shared/errors";
import { formatLogEntry, scrubSensitiveData } from "../shared/logger";
import type {
	VoyageEmbeddingResponse,
	VoyageRerankResponse,
} from "../shared/types";
import { setApiKey } from "./settings";
import {
	buildEmbeddingPayload,
	buildRequestHeaders,
	buildRerankPayload,
	calculateBackoffMs,
	embedDocuments,
	embedQuery,
	handleApiError,
	isRateLimited,
	isServerError,
	isUnauthorized,
	parseEmbeddingResponse,
	parseRerankResponse,
	rerank,
	retryWithBackoff,
	shouldRetry,
	validateApiKey,
} from "./voyage-client";

// Nothing here reaches the real API: every test drives a queued fetch fake. A live call would cost
// money, spend the free tier's 3 RPM, and make the suite depend on Voyage being up.

const API_KEY = "pa-not-a-real-key-0000000000";

// The second copy of settings.test.ts's chrome.storage fake, and deliberately so — rule of three
// says it moves to a shared fixture on the third module that needs it, not this one.
function installStorageFake(): Map<string, unknown> {
	const stored = new Map<string, unknown>();

	const local = {
		async get(
			keys?: string | string[] | null,
		): Promise<Record<string, unknown>> {
			const wanted =
				keys === undefined || keys === null
					? [...stored.keys()]
					: typeof keys === "string"
						? [keys]
						: keys;

			const found: Record<string, unknown> = {};
			for (const key of wanted) {
				if (stored.has(key)) found[key] = stored.get(key);
			}
			return found;
		},
		async set(items: Record<string, unknown>): Promise<void> {
			for (const [key, value] of Object.entries(items)) stored.set(key, value);
		},
		async remove(keys: string | string[]): Promise<void> {
			for (const key of typeof keys === "string" ? [keys] : keys) {
				stored.delete(key);
			}
		},
		async clear(): Promise<void> {
			stored.clear();
		},
	};

	(globalThis as { chrome?: unknown }).chrome = { storage: { local } };

	return stored;
}

type QueuedResponse = {
	status: number;
	body: unknown;
	headers?: Record<string, string>;
	// Sent verbatim instead of JSON.stringify(body), so a test can hand back a 200 that will not
	// parse — the one failure a status code alone cannot express.
	rawBody?: string;
};

type FetchCall = { url: string; init: RequestInit };

const realFetch = globalThis.fetch;

// Replaces fetch with a queue: call N gets response N, and the returned array records what was
// actually sent. Running past the queue throws rather than replaying the last response, so a test
// that expects one request notices when the code makes two.
function installFetchFake(queued: QueuedResponse[]): FetchCall[] {
	const calls: FetchCall[] = [];

	const fakeFetch: typeof fetch = async (input, init) => {
		const next = queued[calls.length];
		calls.push({ url: String(input), init: init ?? {} });

		if (next === undefined) {
			throw new Error(
				`fetch fake ran out of responses at call ${calls.length}`,
			);
		}

		return new Response(next.rawBody ?? JSON.stringify(next.body), {
			status: next.status,
			headers: next.headers ?? {},
		});
	};

	globalThis.fetch = fakeFetch;

	return calls;
}

// A connection that never landed, which is what fetch rejects with — distinct from any HTTP status.
function installFetchFailure(): FetchCall[] {
	const calls: FetchCall[] = [];

	const fakeFetch: typeof fetch = async (input, init) => {
		calls.push({ url: String(input), init: init ?? {} });
		throw new TypeError("Failed to fetch");
	};

	globalThis.fetch = fakeFetch;

	return calls;
}

// The bounds narrowing for calls[n] lives in these two readers instead of in every test.
function payloadOf(calls: FetchCall[], index: number): Record<string, unknown> {
	const call = calls[index];

	if (call === undefined)
		throw new Error(`no request was made at index ${index}`);
	if (typeof call.init.body !== "string") {
		throw new Error("request body was not a JSON string");
	}

	const parsed: unknown = JSON.parse(call.init.body);

	if (typeof parsed !== "object" || parsed === null) {
		throw new Error("request body was not a JSON object");
	}

	return { ...parsed };
}

function headersOf(calls: FetchCall[], index: number): Headers {
	const call = calls[index];

	if (call === undefined)
		throw new Error(`no request was made at index ${index}`);

	return new Headers(call.init.headers);
}

function embedding(seed: number): number[] {
	return Array.from({ length: EMBEDDING_DIM }, (_, i) => (seed + i) / 10_000);
}

function embeddingBody(count: number): VoyageEmbeddingResponse {
	return {
		object: "list",
		data: Array.from({ length: count }, (_, index) => ({
			embedding: embedding(index),
			index,
		})),
		model: VOYAGE_MODEL,
		usage: { total_tokens: 8 },
	};
}

// The duplicate, out-of-range, and non-integer index cases all need a body whose indices are not
// simply 0..n-1 — the one thing embeddingBody cannot express. Returns unknown because an invalid
// index means the body is deliberately not a VoyageEmbeddingResponse.
function bodyWithIndices(indices: number[]): unknown {
	return {
		object: "list",
		data: indices.map((index, position) => ({
			embedding: embedding(position),
			index,
		})),
		model: VOYAGE_MODEL,
		usage: { total_tokens: 8 },
	};
}

function rerankBody(scores: number[]): VoyageRerankResponse {
	return {
		object: "list",
		data: scores.map((score, index) => ({
			index,
			relevance_score: score,
		})),
		model: VOYAGE_RERANK_MODEL,
		usage: { total_tokens: 12 },
	};
}

let stored: Map<string, unknown>;

beforeEach(async () => {
	stored = installStorageFake();
	await setApiKey(API_KEY);
});

afterEach(() => {
	globalThis.fetch = realFetch;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// SECURITY: the key belongs in exactly one place on the wire.
test("buildRequestHeaders carries the key in an Authorization bearer header", () => {
	const headers = new Headers(buildRequestHeaders(API_KEY));

	expect(headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
	expect(headers.get("content-type")).toContain("application/json");
});

// SECURITY: the key-bearing request must not grow a header nobody reviewed. Headers normalises the
// names to lowercase and sorts them, so this pins the exact set rather than the spelling.
test("buildRequestHeaders sends those two headers and nothing else", () => {
	const headers = new Headers(buildRequestHeaders(API_KEY));

	expect([...headers.keys()]).toEqual(["authorization", "content-type"]);
});

test("buildEmbeddingPayload names the embedding model and pins the output dimension", () => {
	expect(buildEmbeddingPayload(["hello"], "document")).toMatchObject({
		model: VOYAGE_MODEL,
		output_dimension: EMBEDDING_DIM,
	});
});

test("buildEmbeddingPayload passes the caller's input_type through untouched", () => {
	expect(buildEmbeddingPayload(["hello"], "query")).toMatchObject({
		input_type: "query",
	});
});

// "input" is Voyage's name for the list, and the one field name here that cannot be guessed from
// the parameter list. Order is load-bearing too: parseEmbeddingResponse restores the caller's
// ordering from the response index, which only lines up if the texts went out in this order.
test("buildEmbeddingPayload sends the texts as input, in the order given", () => {
	expect(buildEmbeddingPayload(["first", "second"], "document")).toMatchObject({
		input: ["first", "second"],
	});
});

test("buildEmbeddingPayload sends those four fields and nothing else", () => {
	const payload = buildEmbeddingPayload(["hello"], "document");

	expect(Object.keys(payload).sort()).toEqual([
		"input",
		"input_type",
		"model",
		"output_dimension",
	]);
});

// The two model lines are a separate family. Passing the embedder as the reranker fails the call.
test("buildRerankPayload names the reranker model and never the embedding model", () => {
	const payload = buildRerankPayload("how do I cancel", ["a", "b"]);

	expect(payload).toMatchObject({ model: VOYAGE_RERANK_MODEL });
	expect(JSON.stringify(payload)).not.toContain(VOYAGE_MODEL);
});

// "documents" is Voyage's name for the candidate list, and the parameter it comes from is called
// something else — the one field name here that a reader cannot infer from the signature. Order is
// load-bearing: the response's index points into this array, and rerank rejects one out of bounds.
test("buildRerankPayload sends the query and candidates under Voyage's names, in order", () => {
	expect(
		buildRerankPayload("how do I cancel", ["first", "second"]),
	).toMatchObject({
		query: "how do I cancel",
		documents: ["first", "second"],
	});
});

test("buildRerankPayload sends those three fields and nothing else", () => {
	const payload = buildRerankPayload("how do I cancel", ["a", "b"]);

	expect(Object.keys(payload).sort()).toEqual(["documents", "model", "query"]);
});

test("parseEmbeddingResponse returns one EMBEDDING_DIM vector per input", () => {
	const vectors = parseEmbeddingResponse(embeddingBody(3));

	expect(vectors).toHaveLength(3);
	for (const vector of vectors) {
		expect(vector).toBeInstanceOf(Float32Array);
		expect(vector).toHaveLength(EMBEDDING_DIM);
	}
});

// The response's index field is the contract, not arrival order — vectors paired with the wrong
// text would store every chunk under a neighbour's meaning and never fail loudly.
test("parseEmbeddingResponse restores the order the texts were sent in", () => {
	const outOfOrder: VoyageEmbeddingResponse = {
		object: "list",
		data: [
			{ embedding: embedding(5_000), index: 1 },
			{ embedding: embedding(10), index: 0 },
		],
		model: VOYAGE_MODEL,
		usage: { total_tokens: 8 },
	};

	const vectors = parseEmbeddingResponse(outOfOrder);

	expect(vectors[0]?.[0]).toBeCloseTo(10 / 10_000, 4);
	expect(vectors[1]?.[0]).toBeCloseTo(5_000 / 10_000, 4);
});

test("parseRerankResponse maps relevance_score to score and keeps the wire's rank order", () => {
	const preSorted: VoyageRerankResponse = {
		object: "list",
		data: [
			{ index: 3, relevance_score: 0.91 },
			{ index: 0, relevance_score: 0.42 },
		],
		model: VOYAGE_RERANK_MODEL,
		usage: { total_tokens: 12 },
	};

	expect(parseRerankResponse(preSorted)).toEqual([
		{ index: 3, score: 0.91 },
		{ index: 0, score: 0.42 },
	]);
});

// The wire is a trust boundary: fetch hands back unknown, and the parser is the one shape check.
// Typing the body at the annotation would be the disguised hatch the project bans.
test("parseEmbeddingResponse throws EmbeddingError on a body that is not the documented shape", () => {
	expect(() =>
		parseEmbeddingResponse({ object: "list", data: "nope" }),
	).toThrow(EmbeddingError);
});

test("parseEmbeddingResponse throws EmbeddingError when a vector is the wrong length", () => {
	const wrongDimension: VoyageEmbeddingResponse = {
		object: "list",
		data: [{ embedding: [0.1, 0.2, 0.3], index: 0 }],
		model: VOYAGE_MODEL,
		usage: { total_tokens: 8 },
	};

	expect(() => parseEmbeddingResponse(wrongDimension)).toThrow(EmbeddingError);
});

// Array.isArray narrows an unknown to any[], so the compiler cannot see a string sitting inside a
// vector — and Float32Array would store it as NaN rather than throwing. The per-component check is
// the only thing standing between a contaminated vector and the database.
test("parseEmbeddingResponse throws EmbeddingError when a vector holds a non-number", () => {
	const contaminated: unknown[] = embedding(0);
	contaminated[7] = "not a number";

	expect(() =>
		parseEmbeddingResponse({
			object: "list",
			data: [{ embedding: contaminated, index: 0 }],
			model: VOYAGE_MODEL,
			usage: { total_tokens: 8 },
		}),
	).toThrow(EmbeddingError);
});

// NaN loses every comparison it takes part in, so the range check cannot catch it: without the
// whole-number check it reaches the assignment and lands under a property named "NaN", leaving a
// returned array that is one vector short with no error raised anywhere.
test("parseEmbeddingResponse throws EmbeddingError on an index that is not a whole number", () => {
	expect(() => parseEmbeddingResponse(bodyWithIndices([Number.NaN]))).toThrow(
		EmbeddingError,
	);
	expect(() => parseEmbeddingResponse(bodyWithIndices([0, 1.5, 2]))).toThrow(
		EmbeddingError,
	);
});

// An index past the end would write a slot nobody asked for and silently lengthen the result.
test("parseEmbeddingResponse throws EmbeddingError on an index outside the response", () => {
	expect(() => parseEmbeddingResponse(bodyWithIndices([0, 2]))).toThrow(
		EmbeddingError,
	);
	expect(() => parseEmbeddingResponse(bodyWithIndices([-1, 0]))).toThrow(
		EmbeddingError,
	);
});

// A repeated index means some other slot is never written, so the returned array would carry a hole
// while its type promises a Float32Array at every position. Rejecting the repeat is what makes the
// gap impossible rather than merely unlikely.
test("parseEmbeddingResponse throws EmbeddingError when an index repeats", () => {
	expect(() => parseEmbeddingResponse(bodyWithIndices([0, 0]))).toThrow(
		EmbeddingError,
	);
});

// An empty batch is a valid response, not a malformed one — the caller gets nothing back and moves
// on, so this must not throw.
test("parseEmbeddingResponse returns an empty array for an empty data list", () => {
	expect(parseEmbeddingResponse(embeddingBody(0))).toEqual([]);
});

test("parseRerankResponse throws EmbeddingError on a body that is not the documented shape", () => {
	expect(() => parseRerankResponse({ data: 7 })).toThrow(EmbeddingError);
});

// typeof null is "object", so the null check is a separate condition from the typeof one and a
// body of null would otherwise reach the "data" test and throw a TypeError instead.
test("parseRerankResponse throws EmbeddingError on a body that is not an object with data", () => {
	expect(() => parseRerankResponse(null)).toThrow(EmbeddingError);
	expect(() => parseRerankResponse("data")).toThrow(EmbeddingError);
	expect(() => parseRerankResponse({ object: "list" })).toThrow(EmbeddingError);
});

// Array.isArray narrows an unknown to any[], so the compiler sees nothing wrong with a number or a
// null sitting where a result belongs — the per-entry object check is the only thing catching it.
test("parseRerankResponse throws EmbeddingError when an entry is not an object", () => {
	expect(() => parseRerankResponse({ data: [7] })).toThrow(EmbeddingError);
	expect(() => parseRerankResponse({ data: [null] })).toThrow(EmbeddingError);
});

// A missing relevance_score would otherwise reach the score field as undefined and rank every
// candidate identically, which is a silent wrong answer rather than a failed search.
test("parseRerankResponse throws EmbeddingError when an entry is missing a field", () => {
	expect(() => parseRerankResponse({ data: [{ index: 0 }] })).toThrow(
		EmbeddingError,
	);
	expect(() =>
		parseRerankResponse({ data: [{ relevance_score: 0.5 }] }),
	).toThrow(EmbeddingError);
});

// The same any[] hole one level down: a string score compares as a string against the threshold
// and a string index cannot address the candidate array rerank sent.
test("parseRerankResponse throws EmbeddingError when a field is the wrong type", () => {
	expect(() =>
		parseRerankResponse({ data: [{ index: 0, relevance_score: "0.91" }] }),
	).toThrow(EmbeddingError);
	expect(() =>
		parseRerankResponse({ data: [{ index: "0", relevance_score: 0.91 }] }),
	).toThrow(EmbeddingError);
});

// NaN loses every comparison it takes part in, so a range check alone cannot catch it, and a
// negative index reads off the front of the candidate array as undefined rather than throwing.
// Neither is a number rerank's upper-bound check would reject, so this is the only guard on them.
test("parseRerankResponse throws EmbeddingError on an index that is not a whole number at or above zero", () => {
	expect(() =>
		parseRerankResponse({ data: [{ index: -1, relevance_score: 0.91 }] }),
	).toThrow(EmbeddingError);
	expect(() =>
		parseRerankResponse({
			data: [{ index: Number.NaN, relevance_score: 0.91 }],
		}),
	).toThrow(EmbeddingError);
	expect(() =>
		parseRerankResponse({ data: [{ index: 1.5, relevance_score: 0.91 }] }),
	).toThrow(EmbeddingError);
});

// Voyage returns document only when the request asks for it, and nothing downstream reads it —
// RerankResult is two fields, and copying the wire entry through would smuggle in a third.
test("parseRerankResponse keeps only index and score", () => {
	const withDocument: VoyageRerankResponse = {
		object: "list",
		data: [{ index: 0, relevance_score: 0.91, document: "the chunk text" }],
		model: VOYAGE_RERANK_MODEL,
		usage: { total_tokens: 12 },
	};

	expect(parseRerankResponse(withDocument)).toEqual([
		{ index: 0, score: 0.91 },
	]);
});

// A query whose candidates all fell below the threshold is a valid empty response, not a malformed
// body — search shows "no results" and must not surface an error.
test("parseRerankResponse returns an empty array for an empty data list", () => {
	const empty: VoyageRerankResponse = {
		object: "list",
		data: [],
		model: VOYAGE_RERANK_MODEL,
		usage: { total_tokens: 4 },
	};

	expect(parseRerankResponse(empty)).toEqual([]);
});

test("isUnauthorized covers 401 and 403 only", () => {
	expect(isUnauthorized(401)).toBe(true);
	expect(isUnauthorized(403)).toBe(true);
	expect(isUnauthorized(429)).toBe(false);
	expect(isUnauthorized(500)).toBe(false);
});

test("isRateLimited covers 429 only", () => {
	expect(isRateLimited(429)).toBe(true);
	expect(isRateLimited(400)).toBe(false);
	expect(isRateLimited(503)).toBe(false);
});

test("isServerError covers 5xx and no 4xx", () => {
	expect(isServerError(500)).toBe(true);
	expect(isServerError(503)).toBe(true);
	expect(isServerError(429)).toBe(false);
	expect(isServerError(400)).toBe(false);
});

// The predicate both naive defaults get wrong: retrying a bad key burns the rate limit, and not
// retrying a 503 hard-fails a call that would have worked a second later.
test("shouldRetry is true for transient failures and false for terminal ones", () => {
	expect(shouldRetry(new RateLimitError("rate limited", 1_000))).toBe(true);
	expect(shouldRetry(new NetworkError("connection reset"))).toBe(true);
	expect(shouldRetry(new ApiKeyError("invalid key"))).toBe(false);
	expect(shouldRetry(new EmbeddingError("batch too large"))).toBe(false);
});

// SECURITY: the whole point of routing failures through one logger call. Only the class name and
// the status reach the console — a NetworkError's message can carry the request body, and the body
// carries chat text.
test("handleApiError logs the error name and status and nothing else", () => {
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

	handleApiError(new NetworkError("connection reset", 503));

	expect(consoleError).toHaveBeenCalledTimes(1);
	expect(consoleError.mock.calls[0]).toEqual([
		"[ERROR] Voyage request failed",
		{ errorName: "NetworkError", status: 503 },
	]);
});

// SECURITY: logger.ts guards context against its allowlist but cannot protect the message argument,
// so this pins the rule from the calling side: the error's own message never becomes that argument.
test("handleApiError keeps the failed call's message out of the console", () => {
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	const plantedText = "how do I get the observer to stop firing mid-stream";

	handleApiError(
		new NetworkError(`sent Bearer ${API_KEY} for "${plantedText}"`, 500),
	);

	const logged = JSON.stringify(consoleError.mock.calls);
	expect(logged).not.toContain(API_KEY);
	expect(logged).not.toContain(plantedText);
});

// RateLimitError fixes its own status, so 429 is logged without postToVoyage supplying one.
test("handleApiError logs 429 for a rate-limit error given no status", () => {
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

	handleApiError(new RateLimitError("rate limited", 1_000));

	expect(consoleError.mock.calls[0]?.[1]).toEqual({
		errorName: "RateLimitError",
		status: 429,
	});
});

// A shape failure has no HTTP response behind it, so the status stays undefined rather than being
// invented from the error class.
test("handleApiError logs no status for a failure with no response behind it", () => {
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

	handleApiError(new EmbeddingError("embeddings data is not an array"));

	expect(consoleError.mock.calls[0]?.[1]).toEqual({
		errorName: "EmbeddingError",
		status: undefined,
	});
});

test("calculateBackoffMs doubles with each attempt", () => {
	expect(calculateBackoffMs(0)).toBeGreaterThan(0);
	expect(calculateBackoffMs(1)).toBe(calculateBackoffMs(0) * 2);
	expect(calculateBackoffMs(2)).toBe(calculateBackoffMs(1) * 2);
});

// Asserts a ceiling exists without pinning its value: doubling forever would schedule a wait
// measured in days.
test("calculateBackoffMs stops growing once it reaches its ceiling", () => {
	expect(calculateBackoffMs(30)).toBe(calculateBackoffMs(31));
});

test("retryWithBackoff retries a rate-limit error and returns the eventual success", async () => {
	vi.useFakeTimers();
	let attempts = 0;

	const pending = retryWithBackoff(async () => {
		attempts++;
		if (attempts === 1) throw new RateLimitError("rate limited", 1_000);
		return "embedded";
	});
	const settled = expect(pending).resolves.toBe("embedded");

	await vi.runAllTimersAsync();
	await settled;

	expect(attempts).toBe(2);
});

test("retryWithBackoff surfaces an ApiKeyError on the first attempt", async () => {
	vi.useFakeTimers();
	let attempts = 0;

	const pending = retryWithBackoff(async () => {
		attempts++;
		throw new ApiKeyError("invalid key");
	});
	const settled = expect(pending).rejects.toBeInstanceOf(ApiKeyError);

	await vi.runAllTimersAsync();
	await settled;

	expect(attempts).toBe(1);
});

test("retryWithBackoff gives up after a bounded number of attempts", async () => {
	vi.useFakeTimers();
	let attempts = 0;

	const pending = retryWithBackoff(async () => {
		attempts++;
		throw new RateLimitError("rate limited", 1_000);
	});
	const settled = expect(pending).rejects.toBeInstanceOf(RateLimitError);

	await vi.runAllTimersAsync();
	await settled;

	expect(attempts).toBeGreaterThan(1);
	expect(attempts).toBeLessThanOrEqual(10);
});

// The one rule in the header with nothing asserting it: a 429 that named its own wait is obeyed
// instead of the computed backoff, which is far shorter on the first retry.
test("retryWithBackoff waits the Retry-After a 429 supplied, not the computed backoff", async () => {
	vi.useFakeTimers();
	let attempts = 0;

	const pending = retryWithBackoff(async () => {
		attempts++;
		if (attempts === 1) throw new RateLimitError("rate limited", 30_000);
		return "embedded";
	});
	const settled = expect(pending).resolves.toBe("embedded");

	await vi.advanceTimersByTimeAsync(calculateBackoffMs(0));
	expect(attempts).toBe(1);

	await vi.advanceTimersByTimeAsync(30_000);
	await settled;

	expect(attempts).toBe(2);
});

// The assertion that cannot be skipped: a swapped input_type degrades every search silently, with
// no error anywhere to trace it back to.
test("embedDocuments sends input_type document", async () => {
	const calls = installFetchFake([{ status: 200, body: embeddingBody(2) }]);

	await embedDocuments(["first message", "second message"]);

	expect(payloadOf(calls, 0).input_type).toBe("document");
});

// The seam the builder's own tests cannot reach: embedDocuments must hand the builder the texts it
// was given, unchanged and in order. A request carrying the right count of wrong strings passes
// every other embedDocuments test, and stores each chunk under a neighbour's meaning.
test("embedDocuments sends its own texts as input, in the order given", async () => {
	const calls = installFetchFake([{ status: 200, body: embeddingBody(2) }]);

	await embedDocuments(["first message", "second message"]);

	expect(payloadOf(calls, 0).input).toEqual([
		"first message",
		"second message",
	]);
});

// The sibling of embedQuery's no-key assertion. The guard is written once per public call, so
// embedQuery's version holds nothing in place here.
test("embedDocuments throws ApiKeyError without calling fetch when no key is stored", async () => {
	stored.clear();
	const calls = installFetchFake([{ status: 200, body: embeddingBody(1) }]);

	await expect(embedDocuments(["first"])).rejects.toBeInstanceOf(ApiKeyError);
	expect(calls).toHaveLength(0);
});

test("embedQuery sends input_type query", async () => {
	const calls = installFetchFake([{ status: 200, body: embeddingBody(1) }]);

	await embedQuery("how do I cancel my plan");

	expect(payloadOf(calls, 0).input_type).toBe("query");
});

// buildEmbeddingPayload takes a list, so the one query has to be wrapped on the way in. A request
// posting a different string entirely passes every other embedQuery test.
test("embedQuery sends its own text as a one-element input list", async () => {
	const calls = installFetchFake([{ status: 200, body: embeddingBody(1) }]);

	await embedQuery("how do I cancel my plan");

	expect(payloadOf(calls, 0).input).toEqual(["how do I cancel my plan"]);
});

// Two entries in a response to one text is contrived, and that is the point: with one entry every
// index returns the same vector, so nothing distinguishes taking the first from taking the last.
// The expected side is round-tripped through Float32Array because the body's doubles lose
// precision on the way into one.
test("embedQuery returns the vector at index 0", async () => {
	installFetchFake([{ status: 200, body: embeddingBody(2) }]);

	const vector = await embedQuery("how do I cancel my plan");

	expect(Array.from(vector)).toEqual(
		Array.from(new Float32Array(embedding(0))),
	);
});

// A 200 whose data list is empty parses cleanly and only fails at the point something reads the
// vector — so embedQuery is the last place it can be named rather than surfacing as undefined.
test("embedQuery throws EmbeddingError when the response holds no vector", async () => {
	installFetchFake([{ status: 200, body: embeddingBody(0) }]);

	await expect(embedQuery("how do I cancel")).rejects.toBeInstanceOf(
		EmbeddingError,
	);
});

test("embedDocuments returns one vector per text", async () => {
	installFetchFake([{ status: 200, body: embeddingBody(2) }]);

	const vectors = await embedDocuments(["first", "second"]);

	expect(vectors).toHaveLength(2);
	expect(vectors[0]).toHaveLength(EMBEDDING_DIM);
});

test("embedQuery returns a single vector", async () => {
	installFetchFake([{ status: 200, body: embeddingBody(1) }]);

	const vector = await embedQuery("how do I cancel my plan");

	expect(vector).toBeInstanceOf(Float32Array);
	expect(vector).toHaveLength(EMBEDDING_DIM);
});

test("embedDocuments sends the stored key in the Authorization header", async () => {
	const calls = installFetchFake([{ status: 200, body: embeddingBody(1) }]);

	await embedDocuments(["first"]);

	expect(headersOf(calls, 0).get("authorization")).toBe(`Bearer ${API_KEY}`);
});

// SECURITY: the one-outbound-host rule from the code side. host_permissions enforces it at
// runtime, but a request built against a stray host would fail as a browser block rather than as
// the mistake it is, so the destination is pinned here too.
test("every request goes to the Voyage host", async () => {
	const calls = installFetchFake([
		{ status: 200, body: embeddingBody(1) },
		{ status: 200, body: rerankBody([0.9]) },
	]);

	await embedQuery("how do I cancel");
	await rerank("how do I cancel", ["cancelling is easy"]);

	expect(calls).toHaveLength(2);
	for (const call of calls) {
		expect(call.url.startsWith(VOYAGE_API_URL)).toBe(true);
	}
});

test("rerank posts the reranker model with the query and its candidates", async () => {
	const calls = installFetchFake([
		{ status: 200, body: rerankBody([0.9, 0.4]) },
	]);

	await rerank("how do I cancel", ["cancelling is easy", "unrelated"]);

	const payload = payloadOf(calls, 0);

	expect(payload.model).toBe(VOYAGE_RERANK_MODEL);
	expect(payload.query).toBe("how do I cancel");
});

// The host test above pins the origin only, so a rerank payload posted to /embeddings passes it.
// Voyage answers that with a 400, which surfaces as "malformed or oversized" and sends the reader
// hunting through the payload rather than the URL.
test("rerank posts to the rerank path", async () => {
	const calls = installFetchFake([{ status: 200, body: rerankBody([0.9]) }]);

	await rerank("how do I cancel", ["cancelling is easy"]);

	const call = calls[0];

	if (call === undefined) throw new Error("no request was made");

	expect(call.url).toBe(`${VOYAGE_API_URL}/rerank`);
});

// The seam buildRerankPayload's own test cannot reach: it pins that "documents" carries whatever
// list it is handed, not that rerank hands it the caller's. A request with the right count of wrong
// candidates scores the wrong text and returns indices into an array nobody sent.
test("rerank sends its own candidates as documents, in order", async () => {
	const calls = installFetchFake([
		{ status: 200, body: rerankBody([0.9, 0.4]) },
	]);

	await rerank("how do I cancel", ["cancelling is easy", "unrelated"]);

	expect(payloadOf(calls, 0).documents).toEqual([
		"cancelling is easy",
		"unrelated",
	]);
});

// The guard is written once per public call, so embedQuery's and embedDocuments' versions hold
// nothing in place here.
test("rerank throws ApiKeyError without calling fetch when no key is stored", async () => {
	stored.clear();
	const calls = installFetchFake([{ status: 200, body: rerankBody([0.9]) }]);

	await expect(
		rerank("how do I cancel", ["cancelling is easy"]),
	).rejects.toBeInstanceOf(ApiKeyError);
	expect(calls).toHaveLength(0);
});

// rerank narrows the wire itself rather than handing VoyageRerankResponse outward, so unknown never
// leaves the module and the caller cannot forget the parse step.
test("rerank returns parsed results in the wire order", async () => {
	installFetchFake([{ status: 200, body: rerankBody([0.9, 0.4]) }]);

	const results = await rerank("how do I cancel", [
		"cancelling is easy",
		"unrelated",
	]);

	expect(results).toEqual([
		{ index: 0, score: 0.9 },
		{ index: 1, score: 0.4 },
	]);
});

// The upper bound is rerank's alone to check: parseRerankResponse never saw the candidates, and
// after rerank returns they are out of scope forever. Without this, index 7 reaches executeSearch,
// which reads position 7 of its own candidate array, gets undefined, and fails naming the wrong
// file. rerankBody cannot express an out-of-range index, so the body is built here.
test("rerank throws EmbeddingError on an index past the candidates it sent", async () => {
	installFetchFake([
		{
			status: 200,
			body: {
				object: "list",
				data: [{ index: 7, relevance_score: 0.9 }],
				model: VOYAGE_RERANK_MODEL,
				usage: { total_tokens: 12 },
			},
		},
	]);

	await expect(
		rerank("how do I cancel", ["cancelling is easy", "unrelated"]),
	).rejects.toBeInstanceOf(EmbeddingError);
});

// 401 is a security failure, not a transient one — a second request only spends rate limit.
test("a 401 surfaces ApiKeyError after exactly one request", async () => {
	const calls = installFetchFake([
		{ status: 401, body: { detail: "invalid api key" } },
	]);

	await expect(embedQuery("how do I cancel")).rejects.toBeInstanceOf(
		ApiKeyError,
	);
	expect(calls).toHaveLength(1);
});

test("a 429 followed by a 200 succeeds on the retry", async () => {
	vi.useFakeTimers();
	const calls = installFetchFake([
		{
			status: 429,
			body: { detail: "rate limited" },
			headers: { "retry-after": "1" },
		},
		{ status: 200, body: embeddingBody(1) },
	]);

	const pending = embedQuery("how do I cancel");
	const settled = expect(pending).resolves.toHaveLength(EMBEDDING_DIM);

	await vi.runAllTimersAsync();
	await settled;

	expect(calls).toHaveLength(2);
});

// No key means no request at all: a paid call with an empty Authorization header would come back
// 401 and read as "your key is wrong" rather than "you have not set one".
test("embedQuery throws ApiKeyError without calling fetch when no key is stored", async () => {
	stored.clear();
	const calls = installFetchFake([{ status: 200, body: embeddingBody(1) }]);

	await expect(embedQuery("how do I cancel")).rejects.toBeInstanceOf(
		ApiKeyError,
	);
	expect(calls).toHaveLength(0);
});

test("validateApiKey is true when Voyage accepts the key", async () => {
	installFetchFake([{ status: 200, body: embeddingBody(1) }]);

	expect(await validateApiKey(API_KEY)).toBe(true);
});

test("validateApiKey is false when Voyage rejects the key", async () => {
	installFetchFake([{ status: 401, body: { detail: "invalid api key" } }]);

	expect(await validateApiKey("pa-wrong-key-000000000000000")).toBe(false);
});

// Onboarding validates a key that storage has never seen, so reading the stored one would answer
// about the wrong key entirely.
test("validateApiKey uses the supplied key rather than the stored one", async () => {
	const candidate = "pa-candidate-key-00000000000";
	const calls = installFetchFake([{ status: 200, body: embeddingBody(1) }]);

	await validateApiKey(candidate);

	expect(headersOf(calls, 0).get("authorization")).toBe(`Bearer ${candidate}`);
});

// "I could not reach Voyage" is not "your key is bad" — returning false here would tell a user to
// replace a key that works.
test("validateApiKey throws on a network failure instead of answering false", async () => {
	installFetchFailure();

	await expect(validateApiKey(API_KEY)).rejects.toBeInstanceOf(NetworkError);
});

// Two rules in one body, because only a retryable status can show both. The rethrow: a 429 is
// "could not find out" exactly like a dead connection, and the free tier's 3 RPM makes it ordinary
// during onboarding. The request count: 429 is the one status retryWithBackoff would act on, so a
// wrapper around the call shows up here as four requests and nowhere else in this file.
test("validateApiKey rethrows a 429 after exactly one request", async () => {
	const calls = installFetchFake([
		{
			status: 429,
			body: { detail: "rate limited" },
			headers: { "retry-after": "1" },
		},
	]);

	await expect(validateApiKey(API_KEY)).rejects.toBeInstanceOf(RateLimitError);
	expect(calls).toHaveLength(1);
});

// A rejected key is terminal, and a second attempt spends a 3 RPM window the user needs to retype
// it. Unlike the 429 above, this count holds with or without a retry wrapper — shouldRetry calls
// ApiKeyError terminal either way — so it pins the verdict path, not the absence of the wrapper.
test("validateApiKey answers false after exactly one request", async () => {
	const calls = installFetchFake([
		{ status: 401, body: { detail: "invalid api key" } },
	]);

	expect(await validateApiKey("pa-wrong-key-000000000000000")).toBe(false);
	expect(calls).toHaveLength(1);
});

// fetch has no default timeout, so without a signal a connection that opens and goes quiet leaves
// the promise pending forever — no rejection, no retry, and a search that never resolves. Asserting
// the signal exists is what pins the wiring; firing it would need control over AbortSignal's timer.
test("every request carries an abort signal so a hung connection cannot pend forever", async () => {
	const calls = installFetchFake([{ status: 200, body: embeddingBody(1) }]);

	await embedQuery("how do I cancel");

	const call = calls[0];

	if (call === undefined) throw new Error("no request was made");

	expect(call.init.signal).toBeInstanceOf(AbortSignal);
});

// A 200 is not a promise that the body is JSON — a proxy or gateway can return an error page with a
// success status. The parse failure has to become the same terminal EmbeddingError a bad shape does,
// since the identical body would fail the identical way on a retry.
test("a 200 whose body is not JSON surfaces EmbeddingError after one request", async () => {
	const calls = installFetchFake([
		{ status: 200, body: null, rawBody: "<html>gateway error</html>" },
	]);

	await expect(embedQuery("how do I cancel")).rejects.toBeInstanceOf(
		EmbeddingError,
	);
	expect(calls).toHaveLength(1);
});

// The unit conversion has nothing else pinning it: Retry-After is seconds on the wire and
// RateLimitError wants milliseconds. Advancing exactly the computed backoff and finding the retry
// has NOT fired is what separates "obeyed the header" from "used the computed wait" — and from
// passing the status through as milliseconds, which would fire sooner still.
test("a 429's Retry-After is read as seconds and waited in full", async () => {
	vi.useFakeTimers();
	const calls = installFetchFake([
		{
			status: 429,
			body: { detail: "rate limited" },
			headers: { "retry-after": "2" },
		},
		{ status: 200, body: embeddingBody(1) },
	]);

	const pending = embedQuery("how do I cancel");
	const settled = expect(pending).resolves.toHaveLength(EMBEDDING_DIM);

	await vi.advanceTimersByTimeAsync(calculateBackoffMs(0));
	expect(calls).toHaveLength(1);

	await vi.advanceTimersByTimeAsync(2_000);
	await settled;

	expect(calls).toHaveLength(2);
});

// A 5xx is Voyage's problem, not the request's, so the same bytes are worth sending again. Getting
// this wrong is silent in the other direction: the call fails once and the user retypes a query
// that would have worked.
test("a 5xx retries and succeeds on the second attempt", async () => {
	vi.useFakeTimers();
	const calls = installFetchFake([
		{ status: 503, body: { detail: "service unavailable" } },
		{ status: 200, body: embeddingBody(1) },
	]);

	const pending = embedQuery("how do I cancel");
	const settled = expect(pending).resolves.toHaveLength(EMBEDDING_DIM);

	await vi.runAllTimersAsync();
	await settled;

	expect(calls).toHaveLength(2);
});

// The oversized-batch case from CLAUDE.md: a 400 means the request itself is wrong, so resending it
// unchanged spends the free tier's 3 RPM to fail identically. The batcher splits; this layer stops.
test("a 400 surfaces EmbeddingError after exactly one request", async () => {
	const calls = installFetchFake([
		{ status: 400, body: { detail: "too many tokens in batch" } },
	]);

	await expect(embedQuery("how do I cancel")).rejects.toBeInstanceOf(
		EmbeddingError,
	);
	expect(calls).toHaveLength(1);
});
// SECURITY: the seam between this module and logger.ts. A Voyage failure is the most likely place
// for a key to end up in a log line, so the scrub is pinned from this side too.
test("a log line carrying the key is redacted before it reaches the console", () => {
	const entry = formatLogEntry(
		"error",
		`Voyage call failed: Bearer ${API_KEY}`,
	);

	expect(entry).not.toContain(API_KEY);
	expect(scrubSensitiveData({ apiKey: API_KEY })).not.toMatchObject({
		apiKey: API_KEY,
	});
});
