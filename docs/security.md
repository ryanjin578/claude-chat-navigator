# security.md

Detailed reasoning behind the security hard-rules in CLAUDE.md. Read this when working on any code that touches the API key, network requests, storage, logging, or analytics. The hard rules live in CLAUDE.md; this file explains *why*, so the rules don't get "helpfully" overridden.

Context that makes this matter: this repo may go public, and the agent can commit. A mistake here is high-stakes and often irreversible — a key in git history is leaked the moment it lands, and rewriting history doesn't un-leak it.

## Data sensitivity tiers

**Tier 1 — never logged, never in analytics, never off-device:**
- **Voyage API key** — only ever in the Authorization header to Voyage.
- **Raw message content** — local-only (IndexedDB); off-device only as the inherent embedding-request payload to Voyage.
- **Raw query text** — never logged or stored raw (hashed first; see below).
- **Embedding vectors** — not harmless floats. They are lossily reversible (embedding-inversion can reconstruct approximate source text) and semantically revealing, so they inherit the sensitivity of the content they encode. Local-only; never logged, never off-device.

**Tier 2 — necessary locally, never exfiltrated:**
- **Chat IDs / conversation URLs** — keying requires them; never put them in analytics events or network payloads.

**Three distinct prohibitions, kept separate:** *never send* (leaves the device — except the two inherent Voyage exceptions: the key in the auth header, and text-to-embed in the request body) · *never persist to analytics* (transient in-memory is fine; a stored event is not) · *never log* (no log sink). Before adding any log/persist/transmit of a value, check it against these tiers.

## Leak vectors to actively guard

- **Error objects** — a raw error from a network or storage boundary may *contain* the key, submitted text, or the response body. `catch (e) { console.error(e) }` on a Voyage call is a Tier-1 leak. Scrub before logging; `logger.ts` exists for this.
- **Source & git** — the key never appears as a string literal, a committed `.env`, or a test fixture. Runtime-loaded from `chrome.storage.local` only. (Repo may go public; the agent can commit — this is why the pre-commit grep hook exists.)
- **The esbuild bundle** — it ships to users' browsers, fully readable. Nothing sensitive is baked into build output; secrets are runtime-only, never build-time.
- **`chrome.storage.sync`** — forbidden for key/content/vectors. `.sync` replicates to Google's servers, which is silent off-device exfiltration. Use `.local` only; never "upgrade" `.local`→`.sync` for convenience.
- **Page DOM** — don't write sensitive data into the page DOM, where page scripts or other extensions can read it.

## Why the network allowlist is a single chokepoint

The only outbound destination is `VOYAGE_API_URL`. Make it one constant referenced everywhere — no dynamically-constructed request URLs, which both defeat review and can evade the lint check. The runtime guarantee is the manifest `host_permissions` (Voyage only): the browser blocks any stray request even if code attempts one. Code rule + manifest must name the same single destination. This makes the entire exfiltration class structurally impossible, which is why it's the most valuable single guardrail in the project.

## Query hashing — why a hash, and why it's acceptable

v1 stores the query as a content hash (via `anonymizeQuery` → `computeHash`), not raw text. A stable per-query key lets analytics correlate a search with its later events (e.g. refinement) without retaining readable queries.

It's acceptable because it is **local-only and disclosed** — not because hashing makes reversal harmless. (Reversibility is treated as real elsewhere: embedding vectors are sensitive precisely *because* they're reversible.) The consistent principle across both decisions: sensitivity is governed by **what crosses the device boundary and what's disclosed**, not by an in-place "it's only local" dismissal. The hash crosses no boundary in v1 and is covered by a short privacy notice; vectors cross no boundary either but carry the full conversation signal, so they additionally never touch a log sink.

Honest framing: hashing gives pseudonymity, not anonymity. A fast non-crypto hash of a short query is dictionary-reversible. That's fine *locally*. **Forward note (deferred, not built):** if v1.1 ever sends analytics off-device, the local-only premise no longer holds — replace the hash with an opaque random per-search ID (`crypto.randomUUID()`), which is content-free and equally safe local or remote.

## Why the key is plaintext — and why NOT to "fix" it

Plaintext in `chrome.storage.local` is the correct v1 design, not a tolerated shortcut. Client-side encryption of a key the client itself must use is security theater: the decryption key has to live somewhere the extension can read at runtime, so anyone who can read `storage.local` can also decrypt. The real protection is the browser's per-extension sandbox isolation; an attacker with local-machine access defeats encryption anyway.

The actual risk here is the agent *adding* homegrown crypto out of pattern-matched diligence — more code, a classic vulnerability source, zero security gain. So: do not invent key encryption or obfuscation in v1. No user-facing "plaintext" warning either — it implies a vulnerability that doesn't meaningfully exist. Honest disclosure is simply "your key is stored locally and sent only to Voyage." ("Encryption" is a v3 line item, to be re-justified against a real threat model if ever — not a v1 concern.)

## The `// SECURITY:` marker

Mark genuinely security-sensitive code with a `// SECURITY:` comment. It does two things: warns every future reader, and makes the sensitive surface greppable (`grep -r "SECURITY:"` = an instant audit inventory). Keep it rare and meaningful — only the surfaces below. Sprinkling it broadly turns it into ignored wallpaper.

Triggering surfaces (also the stop-and-ask surfaces):
1. Reading/writing/transmitting the API key (`settings.ts` key functions, `voyage-client.ts` auth header).
2. Any outbound network request construction (every `fetch` — the allowlist chokepoint).
3. Log/error writes at network or storage boundaries.
4. Any change to manifest `host_permissions`.

## Dependencies are a security surface

Every npm dependency is untrusted third-party code running next to the API key and conversation content, drags in transitive dependencies (trust decisions you never consciously made), and ships in the bundle to every user. Approval required before adding any package beyond the locked stack (Dexie, esbuild, Biome, TypeScript).

Before asking, self-resolve:
1. Platform built-in? (`crypto.randomUUID`, `structuredClone`, `Intl`, `URL`) → use it.
2. Already in a `shared/` module? (debounce/throttle → `timing.ts`, hashing → `hash.ts`) → use it.
3. A few lines to write directly? → write it. (But NOT for hashing/crypto/parsing — those look short but have correctness traps; prefer platform `crypto` primitives.)

Only if none apply *and* the need is genuinely substantial (a real IndexedDB layer is why Dexie earns its place) → stop and ask, stating what, why, and the alternative cost. Dev-only tooling (`@types/*`, test tooling) carries the approval rule for sprawl but far less security weight — it doesn't ship or run beside the key.
