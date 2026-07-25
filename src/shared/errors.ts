export class ApiKeyError extends Error {
	name = "ApiKeyError";
}

// retryAfterMs carries the 429 Retry-After through to SearchResponse's rateLimit variant.
export class RateLimitError extends Error {
	readonly retryAfterMs: number;
	name = "RateLimitError";

	constructor(message: string, retryAfterMs: number) {
		super(message);
		this.retryAfterMs = retryAfterMs;
	}
}

export class NetworkError extends Error {
	name = "NetworkError";
}

export class StorageError extends Error {
	name = "StorageError";
}

export class EmbeddingError extends Error {
	name = "EmbeddingError";
}

export class DatabaseError extends Error {
	name = "DatabaseError";
}
