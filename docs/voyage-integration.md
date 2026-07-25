# voyage-integration.md

Detail behind the Voyage rules in CLAUDE.md. Read this when working on `voyage-client.ts`, `embedding-queue.ts`, or `search-engine.ts`. All facts here were verified against Voyage's docs; where a fact is a *property of the model*, treat it as locked; where it's the *shape of the JSON on the wire*, confirm against the live docs or a real response before parsing.

## Pipeline invariants

These fail **silently** if wrong (no exception, just degraded output), so they're stated with their reasoning:

1. **Two model lines: `voyage-4-lite` for embeddings, `rerank-2.5-lite` for reranking.** Voyage's rerankers are a separate model family — `voyage-4-lite` is *not* a valid reranker, and passing it as the rerank `model` fails the call. Keep them as two distinct constants (`VOYAGE_MODEL`, `VOYAGE_RERANK_MODEL`); never reuse one for both. Final — no model swaps, no OpenAI.

   The lite embedder is deliberate, not cost-cutting: the cross-encoder reranker recovers precision at the final stage, so a heavier embedder pays twice for it. But the reranker only ever sees the top-20 the cosine stage surfaced — **it cannot recover recall.** If golden-set eval shows relevant chunks missing the top 20, upgrade the *embedder* (→ `voyage-4`), not the reranker.

2. **Dimension is a choice, not a fixed fact.** voyage-4-lite is a Matryoshka model supporting `output_dimension` ∈ {256, 512, 1024, 2048}, default 1024. So 1024 is a *default you can change*, not an invariant. Decide the value deliberately (1024 is a fine default; 512 roughly halves IndexedDB storage at a small retrieval-quality cost — a real lever for a local-storage tool), pin it to a named `EMBEDDING_DIM` constant in `constants.ts`, and make storage schema + similarity math both reference that constant. The failure mode "vectors stored at the wrong length" happens only if the chosen dimension and the storage's expected length drift apart — so the canary asserts `vector.length === EMBEDDING_DIM`, never a hardcoded 1024.

3. **Embeddings are normalized to length 1.** This is documented and locked. Because they're unit vectors, cosine similarity equals dot product, and dot product is cheaper. So similarity is a plain dot product — do NOT re-normalize on the hot path. Keep a dev/eval-only canary (`|‖v‖ − 1| < 1e-3` on a sample) so a future Voyage contract change fails loudly in eval instead of quietly degrading rankings. If verification ever shows vectors are *not* normalized, this invariant is wrong and similarity must normalize — stop-and-ask, it's a STRUCTURE.md-level correction.

4. **`input_type` asymmetry.** Voyage applies different backend instructions for queries vs. documents. Pass `input_type: "document"` when embedding chat messages for storage, `input_type: "query"` when embedding the search query. Never use one type for both — it silently degrades retrieval.

5. **Two-stage retrieval.** similarity → top 20 → Voyage rerank → top 10. Don't skip the rerank (it's the main quality lever over raw cosine) and don't rerank the full set (cost/latency).

## Batch limits (hard API caps for voyage-4-lite)

Two simultaneous caps per embedding request, **whichever binds first:**
- **≤ 1,000 texts** (list length).
- **≤ 1,000,000 tokens** total across the list. (voyage-4-lite has one of the highest token ceilings; other models are lower — don't copy a number from a different model.)

The batcher must enforce **both dimensions**, not just count. Accumulate texts into a batch until *either* the count cap *or* a running cumulative-token estimate (reuse `estimateTokenCount`) would be exceeded, then flush. Checking only count is a latent bug: a batch can satisfy ≤1,000 texts while overflowing tokens, the API rejects it with a 400, and if the retry logic treats that as retryable it retries the same oversized batch forever. **A token/size 400 is terminal for that batch as-sized — split it, don't retry it unchanged.**

Per-input note: voyage-4-lite has a 32K context length per individual text, and inputs are truncated to fit by default (`truncation: true`). Your chunks are 200–400 tokens, so this never binds — but it's a distinct limit from the per-request total.

## Error handling & retries

Distinguish retryable from terminal explicitly — either naive default is a bug (retry-only-429 hard-fails a recoverable 503; retry-on-anything spins forever on a bad key):

- **Retryable** (back off, capped attempts): **429** (rate limit), **5xx**, network timeout / connection error.
- **Terminal** (fail fast, surface): **400** (malformed or oversized batch — split, don't retry), **401/403** (bad/missing key — this is a security-surface failure, route the user to fix their key, not a transient retry), any other 4xx.
- Bounded retry count + backoff ceiling — never an unbounded loop. Exhausting retries on a retryable error becomes terminal (throw → boundary).

This predicate is shared: indexing retries on it; search hard-fails but still uses it to render the right message (a 401 "fix your key" vs. a 503 "try again").

## Rate limits (free tier)

Free tier without a payment method: **3 RPM and 10K TPM** (requests- and tokens-per-minute). For indexing, **TPM binds first** — at ~400-token chunks, 10K TPM is only ~25 chunks/minute regardless of how you batch. So large-chat indexing *will* hit the limit, and backoff must respect the per-minute *token* budget, not just request count. (This is why the design assumes indexing is slow and incremental on free tier, not a one-shot bulk pass.)

Cost context: the first 200M tokens are free for voyage-4-lite. For a personal tool that's effectively unlimited, so the near-term pressure is the *rate* limit (TPM), not dollars. The "every search is paid" framing (Enter-only search) is about rate-limit and quota discipline more than cost in v1.

## Request/response shape

Not locked here — the field names, JSON nesting, and where the vector sits in the response are *wire shape*, not model properties. Confirm them against the live Voyage docs or a real pasted response before writing parsing code. When unsure whether a given fact is "locked property" or "wire shape," treat it as wire shape and verify.
