# error-conventions.md

Detail behind the error-handling rules in CLAUDE.md. Read this when deciding how a function should signal failure, or where to put a try/catch.

## Choose the signal by failure type

There is no single universal convention — pick by what kind of failure it is:

- **Normal / expected absence** (cache miss, no search results, a lookup that legitimately finds nothing) → **nullable return** (`T | null`). The caller handles it as a normal branch, not an error. Under `strict` + `noUncheckedIndexedAccess` the compiler forces the caller to handle the null, which is what you want.
- **Genuine error that should abort the operation** (Voyage API down, network failure, malformed response, missing API key at search time) → **throw**. Caught at one top-level boundary that renders a user-facing error state. For search specifically: show the error, no keyword fallback.
- **Result types** (`Result<T, E>` / either-style) → not adopted in v1. Too much ceremony for this project; revisit later if the throw/nullable split proves insufficient.

The one hard rule across all of it: **never swallow errors.** No empty catch blocks; no catch that silences a failure.

## Try/catch goes at recovery boundaries only

A try/catch belongs at the nearest point up the call stack that can actually *act* on the failure — show it, retry it, or translate it. Never per-function. Errors thrown deep should propagate untouched until they reach a boundary that has the context to act.

Boundaries in this project:
1. **Search top level** → renders an error state, branched by error type.
2. **Indexing / embedding loop** → retry-with-backoff on retryable errors (see voyage-integration.md for the retryable-vs-terminal split); per-chunk skip-or-abort.
3. **Cross-context messaging** (`message-router.ts`) → catch, return a structured error, don't kill the channel.

Between boundaries (`chunker`, similarity math, DOM parsers): no try/catch — throw and propagate.

## Caveats that cause silent failures if missed

- **Async / fire-and-forget:** a try/catch only catches a rejection if the failing operation is `await`ed inside it. A fire-and-forget call (e.g. kicking off background queue work without awaiting) bypasses every boundary and rejects *silently*. Give those their own `.catch()`. An unobserved promise rejection is a swallowed error.
- **`chrome.*` callbacks:** some `chrome.*` APIs report failure via `chrome.runtime.lastError` inside a callback rather than throwing — a try/catch won't catch those. Check `lastError` explicitly, or use the promise-based forms.
- **Translation at the boundary:** the boundary shows a human-readable message. Never render a raw `error.message` or stack to the user.
- **Never log a raw error from a network or storage boundary** — it may contain the API key, submitted message text, or a response body. Scrub it first (`logger.ts`). `catch (e) { console.error(e) }` on a Voyage call is a Tier-1 data leak (see security.md).

## The absolute

Caught means handled meaningfully, or not caught at all. Never an empty catch; never a catch that disguises a genuine error as a nullable/expected absence (that collapses a real failure into the "no results" path and hides it).
