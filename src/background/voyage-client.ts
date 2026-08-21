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
	VoyageError,
} from "../shared/errors";
import { log } from "../shared/logger";
import type { RerankResult } from "../shared/types";
import { getApiKey } from "./settings";

// Every Voyage AI call the extension makes — embeddings, reranking, key validation — goes through
// this file, so a provider swap or a wire-shape fix is a single-file edit.
// SECURITY: VOYAGE_API_URL is the extension's only outbound destination, and the API key exists
// here only as an argument on its way into an Authorization header. Never logged, never in a
// payload or URL, never stored — settings.ts owns storage.

// A failed call reaches the rest of the extension only as a typed error from shared/errors:
// postToVoyage owns the status mapping, shouldRetry reads the class rather than the status, and
// retryWithBackoff acts on it — the retry rule lives in one place.

const EMBEDDINGS_PATH = "/embeddings";
const RERANK_PATH = "/rerank";

// Free tier is 3 RPM and 10K TPM, so doubling from one second reaches the ~20s a rate-limit window
// actually costs by the third attempt. The ceiling caps growth at a minute; the attempt cap is what
// makes "retryable" bounded rather than a loop.
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CEILING_MS = 60_000;
const MAX_RETRY_ATTEMPTS = 4;

// fetch has no default timeout, so a connection that opens then goes quiet pends forever and leaves
// retryWithBackoff nothing to act on. Generous by design — nothing here legitimately runs this
// long, and a false abort throws away a call Voyage already billed.
const REQUEST_TIMEOUT_MS = 30_000;

// SECURITY: builds the only header that ever carries the API key — the Authorization and
// content-type pair every Voyage request sends. The key arrives from settings.getApiKey(), or from
// the user's own input for validateApiKey, and leaves this module only inside this header.
export function buildRequestHeaders(key: string): Record<string, string> {
	return {
		Authorization: `Bearer ${key}`,
		"Content-Type": "application/json",
	};
}

// The body of an embeddings request: the texts, VOYAGE_MODEL, the caller's input_type, and
// output_dimension pinned to EMBEDDING_DIM. Sending the dimension is what carries a re-tuned
// EMBEDDING_DIM to the API; omit it and Voyage returns 1024-long vectors the database drops as
// stale-dimension junk.
// ASSUMPTION: "output_dimension" is the wire name for the Matryoshka choice. The live probe
// confirms Voyage honours the field; the name is still unconfirmed against the docs.
export function buildEmbeddingPayload(
	texts: string[],
	inputType: string,
): object {
	return {
		input: texts,
		model: VOYAGE_MODEL,
		input_type: inputType,
		output_dimension: EMBEDDING_DIM,
	};
}

// The body of a rerank request: query, candidate texts under Voyage's "documents", and
// VOYAGE_RERANK_MODEL. The model is always the reranker family, never VOYAGE_MODEL — an embedding
// model is not a valid reranker and the call fails outright.
export function buildRerankPayload(
	query: string,
	candidates: string[],
): object {
	return {
		query,
		documents: candidates,
		model: VOYAGE_RERANK_MODEL,
	};
}

// The embeddings wire's trust boundary: takes parsed JSON as unknown, validates the documented
// shape, returns vectors in the order the caller sent its texts — keyed off the response's index
// field, not arrival order. Throws EmbeddingError on a malformed body or a vector that is not
// EMBEDDING_DIM long; either means Voyage's contract and this extension disagree, which is a bug to
// surface rather than a value to store.
export function parseEmbeddingResponse(response: unknown): Float32Array[] {
	if (
		typeof response !== "object" ||
		response === null ||
		!("data" in response)
	)
		throw new EmbeddingError(
			"embeddings body is not an object with a data field",
		);

	if (!Array.isArray(response.data))
		throw new EmbeddingError("embeddings data is not an array");

	const data: unknown[] = response.data;
	const embeddings: Float32Array[] = [];

	for (const entry of data) {
		if (
			typeof entry !== "object" ||
			entry === null ||
			!("embedding" in entry) ||
			!("index" in entry)
		)
			throw new EmbeddingError(
				"embeddings entry is not an object with embedding and index",
			);

		if (!Array.isArray(entry.embedding) || typeof entry.index !== "number")
			throw new EmbeddingError(
				"embeddings entry has a non-array embedding or a non-number index",
			);

		if (entry.embedding.length !== EMBEDDING_DIM)
			throw new EmbeddingError(
				`embedding vector is ${entry.embedding.length} long, not ${EMBEDDING_DIM}`,
			);

		if (
			!Number.isInteger(entry.index) ||
			entry.index < 0 ||
			entry.index >= data.length
		)
			throw new EmbeddingError(
				"embeddings entry index is not a whole number inside the response",
			);

		for (const component of entry.embedding) {
			if (typeof component !== "number")
				throw new EmbeddingError(
					"embedding vector holds a non-number component",
				);
		}

		if (embeddings[entry.index] !== undefined)
			throw new EmbeddingError("embeddings response repeated an index");

		embeddings[entry.index] = new Float32Array(entry.embedding);
	}

	return embeddings;
}

// The rerank wire's trust boundary: takes parsed JSON as unknown, narrows to {index, score} pairs
// where index points into the candidate array that was sent and score is the wire's
// relevance_score. Throws EmbeddingError on a malformed body or an index below zero — rerank owns
// the upper bound, being the only side that knows how many candidates went out. Voyage sorts by
// relevance, so array order is rank order and nothing downstream re-sorts.
export function parseRerankResponse(response: unknown): RerankResult[] {
	if (
		typeof response !== "object" ||
		response === null ||
		!("data" in response)
	)
		throw new EmbeddingError("rerank body is not an object with a data field");

	if (!Array.isArray(response.data))
		throw new EmbeddingError("rerank data is not an array");

	const results: unknown[] = response.data;
	const ranked: RerankResult[] = [];

	for (const entry of results) {
		if (
			typeof entry !== "object" ||
			entry === null ||
			!("index" in entry) ||
			!("relevance_score" in entry)
		)
			throw new EmbeddingError(
				"rerank entry is not an object with index and relevance_score",
			);

		if (
			typeof entry.index !== "number" ||
			typeof entry.relevance_score !== "number"
		)
			throw new EmbeddingError(
				"rerank entry has a non-number index or a non-number relevance_score",
			);

		if (!Number.isInteger(entry.index) || entry.index < 0)
			throw new EmbeddingError(
				"rerank entry index is not a whole number at or above zero",
			);

		ranked.push({ index: entry.index, score: entry.relevance_score });
	}

	return ranked;
}

// 403 counts: an entitlement failure is a key problem, not a request problem.
export function isUnauthorized(status: number): boolean {
	return status === 401 || status === 403;
}

export function isRateLimited(status: number): boolean {
	return status === 429;
}

export function isServerError(status: number): boolean {
	return status >= 500 && status < 600;
}

// The retry predicate for every Voyage call: true for RateLimitError and NetworkError (429, 5xx, or
// a connection that never landed), false for ApiKeyError and EmbeddingError (bad key, malformed or
// oversized batch). Both naive defaults are bugs — retry-only-429 hard-fails a recoverable 503,
// retry-on-anything spins forever on a bad key.
export function shouldRetry(error: Error): boolean {
	return error instanceof RateLimitError || error instanceof NetworkError;
}

// SECURITY: the one place a failed Voyage call is written down. Logs the error's name and status
// through logger.log and nothing else — a raw network error can carry the Authorization header or
// the request body, so the error object itself never reaches a console. Logging half only; the
// retry decision is shouldRetry's.
export function handleApiError(error: Error): void {
	const status = error instanceof VoyageError ? error.status : undefined;
	log("error", "Voyage request failed", { errorName: error.name, status });
}

// Wait before retry `attempt`, counting from 0: BACKOFF_BASE_MS doubled per attempt, clamped at
// BACKOFF_CEILING_MS. No jitter — one browser, one request at a time, no herd to spread.
export function calculateBackoffMs(attempt: number): number {
	return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CEILING_MS);
}

// Runs fn, retrying while shouldRetry calls the failure transient, up to MAX_RETRY_ATTEMPTS. Waits
// the error's own retryAfterMs when a 429 supplied one, else calculateBackoffMs(attempt). Terminal
// errors rethrow on the spot, a spent budget rethrows the last — never unbounded, never swallowed.
export async function retryWithBackoff<T>(fn: () => Promise<T>): Promise<T> {
	let lastError: Error | undefined;

	for (let attempt = 0; attempt < MAX_RETRY_ATTEMPTS; attempt++) {
		try {
			return await fn();
		} catch (error) {
			if (!(error instanceof Error) || !shouldRetry(error)) throw error;

			lastError = error;
			if (attempt === MAX_RETRY_ATTEMPTS - 1) break;

			const waitMs =
				error instanceof RateLimitError && error.retryAfterMs > 0
					? error.retryAfterMs
					: calculateBackoffMs(attempt);
			await new Promise((resolve) => setTimeout(resolve, waitMs));
		}
	}

	throw lastError;
}

// Logs a failed call through handleApiError, then rethrows it unchanged. The single exit for every
// failure postToVoyage produces, so "logged exactly once before leaving this module" is a property
// of the file rather than a check repeated at each throw site.
function logAndThrow(failure: VoyageError): never {
	handleApiError(failure);
	throw failure;
}

// SECURITY: the only fetch in the extension, and the only place the key meets the wire — every
// public call routes through here. Posts one JSON payload to VOYAGE_API_URL + path with
// buildRequestHeaders(key); returns the body parsed but unvalidated, since the caller's parser is
// the shape check. Failures leave only as typed errors: 401/403 -> ApiKeyError, 429 ->
// RateLimitError carrying Retry-After as ms, 5xx and a fetch that never lands or outruns
// REQUEST_TIMEOUT_MS -> NetworkError, every other non-2xx and a 2xx body that will not parse as
// JSON -> EmbeddingError.
async function postToVoyage(
	path: string,
	payload: object,
	key: string,
): Promise<unknown> {
	let response: Response;

	try {
		response = await fetch(`${VOYAGE_API_URL}${path}`, {
			method: "POST",
			headers: buildRequestHeaders(key),
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), // ceiling on request duration
		});
	} catch {
		logAndThrow(new NetworkError("voyage request never completed"));
	}

	if (response.ok) {
		try {
			return await response.json();
		} catch {
			logAndThrow(
				new EmbeddingError(
					"voyage returned a body that is not json",
					response.status,
				),
			);
		}
	} else {
		const status = response.status;

		if (isUnauthorized(status))
			logAndThrow(new ApiKeyError("voyage rejected the api key", status));
		else if (isRateLimited(status)) {
			// Voyage sends no Retry-After on a 429 (verified 2026-08-20), so this reads null and the
			// computed backoff is what actually runs. Kept for the day one appears: delta-seconds is
			// used as sent, an HTTP-date parses to NaN and falls back.
			const retryAfter = response.headers.get("retry-after");
			const seconds = retryAfter === null ? 0 : Number.parseInt(retryAfter, 10);
			const retryAfterMs =
				Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;

			logAndThrow(
				new RateLimitError("voyage rate limit reached", retryAfterMs),
			);
		} else if (isServerError(status))
			logAndThrow(new NetworkError("voyage returned a server error", status));
		else
			logAndThrow(
				new EmbeddingError(
					"voyage rejected the request as malformed or oversized",
					status,
				),
			);
	}
}

// Embeds chat text for storage with input_type "document". One vector per input, in the order the
// texts were given. The asymmetry is load-bearing: Voyage instructs the model differently for
// documents than for queries, and the wrong type degrades every later search silently rather than
// failing. Throws ApiKeyError with no key stored; the caller batches within the API caps.
export async function embedDocuments(texts: string[]): Promise<Float32Array[]> {
	const apiKey = await getApiKey();

	if (apiKey === null) throw new ApiKeyError("no api key stored");

	const response = await retryWithBackoff(() =>
		postToVoyage(
			EMBEDDINGS_PATH,
			buildEmbeddingPayload(texts, "document"),
			apiKey,
		),
	);

	return parseEmbeddingResponse(response);
}

// Embeds one search query with input_type "query" — the other half of the asymmetry, and the only
// embedding call a search makes. Throws ApiKeyError with no key stored, EmbeddingError when Voyage
// returns no vector. query-cache sits in front of this, never inside, so every call here is billed.
export async function embedQuery(text: string): Promise<Float32Array> {
	const apiKey = await getApiKey();

	if (apiKey === null) throw new ApiKeyError("no api key stored");

	const response = await retryWithBackoff(() =>
		postToVoyage(
			EMBEDDINGS_PATH,
			buildEmbeddingPayload([text], "query"),
			apiKey,
		),
	);
	const vectors = parseEmbeddingResponse(response);

	if (vectors[0] === undefined) {
		throw new EmbeddingError("voyage returned no embedding for the query");
	}

	return vectors[0];
}

// Scores the candidates against the query with the cross-encoder reranker. Returns {index, score}
// in Voyage's relevance order — the main quality lever over raw cosine, and why a lite embedder
// suffices. Throws EmbeddingError on an index outside the candidates it sent: parseRerankResponse
// never saw them, and once this returns they are gone, so this is the only place that check exists.
// Cannot recover recall — it sees only what the similarity stage already surfaced.
export async function rerank(
	query: string,
	candidates: string[],
): Promise<RerankResult[]> {
	const apiKey = await getApiKey();

	if (apiKey === null) throw new ApiKeyError("no api key stored");

	const response = await retryWithBackoff(() =>
		postToVoyage(RERANK_PATH, buildRerankPayload(query, candidates), apiKey),
	);
	const results = parseRerankResponse(response);

	for (const result of results) {
		if (result.index >= candidates.length) {
			throw new EmbeddingError(
				"voyage returned an index outside the candidates sent",
			);
		}
	}

	return results;
}

// SECURITY: takes the key as an argument, never from storage — onboarding validates a key that is
// not stored yet, and nothing here writes one.
// True when a minimal embedding call succeeds on the supplied key, false when Voyage rejects it.
// Single source of truth for onboarding and options both, so neither grows its own test call. Not
// retried — a rejected key is terminal, and on 3 RPM a retry spends the window the user needs to
// retype. Every other failure throws: "could not find out" is not "bad key".
export async function validateApiKey(key: string): Promise<boolean> {
	try {
		await postToVoyage(
			EMBEDDINGS_PATH,
			buildEmbeddingPayload(["folk"], "query"),
			key,
		);
	} catch (error) {
		if (error instanceof ApiKeyError) return false;
		throw error;
	}

	return true;
}
