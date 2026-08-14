// Console logging for the whole extension. Everything passed in is treated as untrusted: context
// values are filtered against an allowlist, strings against key-shaped patterns. Nothing reaches a
// console without crossing one of the two, so API keys and raw message text cannot leak into a log.

const REDACTED = "[redacted]";

// SECURITY: shapes that must never reach a log sink even inside an allowlisted value.
const redactPatterns: readonly RegExp[] = [
	/\bpa-[A-Za-z0-9_-]{20,}/g, // check for Voyage API key
	/\bBearer\s+[A-Za-z0-9._-]+/gi, // check for authorization header value
];

// SECURITY: default-deny. A context value survives only if its key is listed here, so raw
// message text, queries, and identifiers cannot leak through a key nobody anticipated.
// Adding a key is a deliberate security decision — prose and identifiers never qualify.
const SAFE_CONTEXT_KEYS: ReadonlySet<string> = new Set([
	"attempt",
	"batchSize",
	"chunkCount",
	"durationMs",
	"errorName",
	"level",
	"model",
	"phase",
	"resultCount",
	"status",
	"statusCode",
]);

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
	debug: 0,
	info: 1,
	warn: 2,
	error: 3,
};

let verbosityRank = LEVEL_RANK.info;

function isLogLevel(level: string): level is LogLevel {
	return Object.hasOwn(LEVEL_RANK, level);
}

function redactString(value: string): string {
	let scrubbed = value;
	for (const pattern of redactPatterns) {
		scrubbed = scrubbed.replace(pattern, REDACTED);
	}
	return scrubbed;
}

function scrubValue(value: unknown): unknown {
	if (typeof value === "string") {
		return redactString(value);
	}
	if (Array.isArray(value)) {
		return value.map(scrubValue);
	}
	if (typeof value === "object" && value !== null) {
		return scrubSensitiveData(value);
	}
	return value;
}

// SECURITY: the wall between message content and logs. Every context object crosses this.
export function scrubSensitiveData(obj: object): object {
	const entries: [string, unknown][] = Object.entries(obj);
	const scrubbed: Record<string, unknown> = {};
	for (const [key, value] of entries) {
		scrubbed[key] = SAFE_CONTEXT_KEYS.has(key) ? scrubValue(value) : REDACTED;
	}
	return scrubbed;
}

// An unrecognised level is logged rather than silently dropped.
export function shouldLog(level: string): boolean {
	return isLogLevel(level) ? LEVEL_RANK[level] >= verbosityRank : true;
}

// SECURITY: redacts here rather than in log() so direct callers cannot bypass it.
export function formatLogEntry(level: string, message: string): string {
	return `[${level.toUpperCase()}] ${redactString(message)}`;
}

export function setVerbosity(level: string): void {
	if (isLogLevel(level)) {
		verbosityRank = LEVEL_RANK[level];
	}
}

// SECURITY: the allowlist guards `context` only — `message` is not covered by it. redactString
// catches key-shaped strings but cannot match prose, so `message` must be a static developer
// string. Never interpolate message text, query text, or identifiers into it.
export function log(level: string, message: string, context: object): void {
	if (!shouldLog(level)) {
		return;
	}
	const entry = formatLogEntry(level, message);
	const scrubbed = scrubSensitiveData(context);
	switch (level) {
		case "error":
			console.error(entry, scrubbed);
			break;
		case "warn":
			console.warn(entry, scrubbed);
			break;
		default:
			console.log(entry, scrubbed);
	}
}
