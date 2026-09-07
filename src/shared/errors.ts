// Base for the four failures that cross the Voyage boundary; status is undefined when no response
// arrived to take one from.
export class VoyageError extends Error {
	readonly status: number | undefined;

	constructor(message: string, status?: number) {
		super(message);
		this.status = status;
	}
}

export class ApiKeyError extends VoyageError {
	name = "ApiKeyError";
}

// retryAfterMs carries the 429 Retry-After through to SearchResponse's rateLimit variant.
export class RateLimitError extends VoyageError {
	readonly retryAfterMs: number;
	name = "RateLimitError";

	constructor(message: string, retryAfterMs: number) {
		super(message, 429);
		this.retryAfterMs = retryAfterMs;
	}
}

export class NetworkError extends VoyageError {
	name = "NetworkError";
}

export class EmbeddingError extends VoyageError {
	name = "EmbeddingError";
}

// Storage failures never carry an HTTP status, so they stay off VoyageError.
export class StorageError extends Error {
	name = "StorageError";
}

export class DatabaseError extends Error {
	name = "DatabaseError";
}
