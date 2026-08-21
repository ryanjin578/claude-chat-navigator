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
// SECURITY: the only outbound network destination in the extension is VOYAGE_API_URL, and the API
// key exists here only as an argument on its way into an Authorization header. It is never logged,
// never placed in a payload or URL, and never stored — settings.ts owns storage.

// A failed call reaches the rest of the extension only as one of the typed errors in
// shared/errors: postToVoyage owns the status mapping, shouldRetry reads the class rather than
// the status, and retryWithBackoff acts on it — the retry rule lives in one place.

const EMBEDDINGS_PATH = "/embeddings";
const RERANK_PATH = "/rerank";

// Free tier is 3 RPM and 10K TPM, so a doubling wait from one second reaches the ~20s a rate-limit
// window actually costs by the third attempt. The ceiling stops it growing past a minute, and the
// attempt cap is what makes "retryable" bounded rather than a loop.
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CEILING_MS = 60_000;
const MAX_RETRY_ATTEMPTS = 4;

// fetch has no default timeout, so a connection that opens and then goes quiet leaves the promise
// pending forever and retryWithBackoff with no failure to act on. Generous by design — nothing in
// this workload legitimately runs this long, and a false abort throws away a call Voyage billed.
const REQUEST_TIMEOUT_MS = 30_000;

// SECURITY: builds the only header that ever carries the API key. Returns the Authorization and
// content-type pair every Voyage request sends; the key arrives from settings.getApiKey() (or, for
// validateApiKey, from the user's own input) and leaves this module only inside this header.
export function buildRequestHeaders(key: string): Record<string, string> {
	return {
		Authorization: `Bearer ${key}`,
		"Content-Type": "application/json",
	};
}

// The body of an embeddings request: the texts, VOYAGE_MODEL, the caller's input_type, and
// output_dimension pinned to EMBEDDING_DIM. Sending the dimension is what makes a re-tuned
// EMBEDDING_DIM travel to the API instead of quietly returning 1024-long vectors that the database
// then drops as stale-dimension junk.
// ASSUMPTION: "output_dimension" is the wire name for the Matryoshka choice — confirm against
// Voyage's docs before implementing.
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

// The body of a rerank request: the query, the candidate texts, and VOYAGE_RERANK_MODEL. The model
// here is the reranker family and never VOYAGE_MODEL — an embedding model is not a valid reranker
// and the call fails outright.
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

// The trust boundary for the embeddings wire (ratified 2026-08-19): takes the parsed JSON as
// unknown, validates the documented shape, and returns vectors ordered the way the caller sent its
// texts, keyed off the response's index field rather than arrival order. Throws EmbeddingError on
// a malformed body or a vector that is not EMBEDDING_DIM long — either means the Voyage contract
// and this extension disagree, which is a bug to surface, not a value to store.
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

// The trust boundary for the rerank wire (ratified 2026-08-19): takes the parsed JSON as unknown,
// validates it, and narrows to {index, score} pairs, where index points into the candidate array
// that was sent and score is the wire's relevance_score. Throws EmbeddingError on a malformed body
// or an index that is not a whole number at or above zero — rerank owns the upper bound, being the
// only side that knows how many candidates went out. Voyage returns results sorted by relevance,
// so array order is rank order and nothing downstream re-sorts.
export function parseRerankResponse(response: unknown): RerankResult[] {
	if (
		typeof response !== "object" ||
		response === null ||
		!("results" in response)
	)
		throw new EmbeddingError(
			"rerank body is not an object with a results field",
		);

	if (!Array.isArray(response.results))
		throw new EmbeddingError("rerank results is not an array");

	const results: unknown[] = response.results;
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

// True for 401 and 403 — the key is missing, wrong, or not entitled. Terminal, not transient:
// retrying a bad key only burns the rate limit, so this routes the user to fix their key instead.
export function isUnauthorized(status: number): boolean {
	return status === 401 || status === 403;
}

// True for 429 only — the free tier's 3 RPM / 10K TPM ceiling. The one status whose response
// carries a Retry-After worth more than the computed backoff.
export function isRateLimited(status: number): boolean {
	return status === 429;
}

// True for 5xx — Voyage's problem rather than the request's, so it is worth sending again
// unchanged. Every non-429 4xx is terminal: the same request would fail the same way.
export function isServerError(status: number): boolean {
	return status >= 500 && status < 600;
}

// The retry predicate for every Voyage call: true for RateLimitError and NetworkError (a 429, a
// 5xx, or a connection that never landed), false for ApiKeyError and EmbeddingError (a bad key, or
// a malformed or oversized batch). Both naive defaults are bugs — retry-only-429 hard-fails a
// recoverable 503, and retry-on-anything spins forever on a bad key.
export function shouldRetry(error: Error): boolean {
	return error instanceof RateLimitError || error instanceof NetworkError;
}

// SECURITY: the one place a failed Voyage call is written down. Logs the error's name and the
// status through logger.log and nothing else — a raw network error can carry the Authorization
// header or the request body, so the error object itself never reaches a console. (Ratified
// 2026-08-19: this is the logging half only; the retry decision belongs to shouldRetry, and a
// void return could not carry one anyway.)
export function handleApiError(error: Error): void {
	const status = error instanceof VoyageError ? error.status : undefined;
	log("error", "Voyage request failed", { errorName: error.name, status });
}

// The wait before retry number `attempt`, counting from 0: BACKOFF_BASE_MS doubled per attempt and
// clamped at BACKOFF_CEILING_MS. Deterministic, with no jitter — one browser makes one Voyage
// request at a time here, so there is no thundering herd to spread out.
export function calculateBackoffMs(attempt: number): number {
	return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CEILING_MS);
}

// Runs fn, retrying while shouldRetry calls the failure transient, up to MAX_RETRY_ATTEMPTS. Waits
// the error's own retryAfterMs when a 429 supplied one, otherwise calculateBackoffMs(attempt). A
// terminal error is rethrown on the spot and a spent budget rethrows the last one, so this never
// loops unbounded and never swallows — the caller's boundary still sees every failure.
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

// Logs a failed Voyage call through handleApiError and rethrows it unchanged. The single exit
// every failure in postToVoyage takes, so "written down exactly once before it leaves this
// module" is a property of the file rather than a check repeated at each throw site.
function logAndThrow(failure: VoyageError): never {
	handleApiError(failure);
	throw failure;
}

// SECURITY: the only fetch in the extension, and the only place the key meets the wire — every
// public call goes through here (ratified 2026-08-19). Posts one JSON payload to
// VOYAGE_API_URL + path with buildRequestHeaders(key), returning the response body parsed but
// unvalidated — the caller's parser is the shape check. A failure leaves here only as a typed
// error: 401/403 -> ApiKeyError, 429 -> RateLimitError carrying Retry-After as ms, 5xx and a fetch
// that never lands or outruns REQUEST_TIMEOUT_MS -> NetworkError, every other non-2xx and a 2xx
// body that will not parse as JSON -> EmbeddingError.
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
			// ASSUMPTION: Voyage sends Retry-After as delta-seconds. HTTP also permits an
			// HTTP-date, which parses to NaN here and falls back to the computed backoff.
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

// Embeds chat text for storage with input_type "document", returning one vector per input in the
// order the texts were given. The asymmetry is load-bearing: Voyage instructs the model differently
// for documents than for queries, and the wrong type degrades every later search silently instead
// of failing. Throws ApiKeyError when no key is stored; the caller batches within the API caps.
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
// embedding call a search makes. Throws ApiKeyError when no key is stored. The query cache sits in
// front of this function rather than inside it, so every call that reaches here is a paid request.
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

// Scores the candidates against the query with the cross-encoder reranker, returning {index, score}
// pairs in Voyage's relevance order — the main quality lever over raw cosine, and the reason a lite
// embedder suffices. Narrows the wire through parseRerankResponse and throws EmbeddingError on an
// index that does not point into the candidates it was given, which only this function can check.
// It cannot recover recall, seeing only what the similarity stage already surfaced.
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

// SECURITY: takes the key as an argument instead of reading storage — onboarding validates a key
// that is not stored yet, and nothing here writes one.
// True when a minimal embedding call succeeds on the supplied key, false when Voyage rejects it.
// The single source of truth both onboarding and options call, so neither grows its own test call.
// Not retried, and a network failure throws rather than returning false — that is "unknown", not
// "bad key", and telling users their working key is invalid is the worse answer.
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
