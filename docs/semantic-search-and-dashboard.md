# Design: Hybrid (semantic + fuzzy) search + a local dashboard

Status: proposal / discussion
Scope: two related additions to `respawn` — hybrid search over saved
transcripts (semantic meaning + fuzzy keyword, blended), and a local web
dashboard to drive search and resume visually.

## Why

Today `respawn` resolves a session by **exact key**: a branch name or a PR
number. `findLatestSession` and `findLatestPrSession` in `src/index-file.ts`
filter on `repo + branch` or `repo + pr`. That is perfect when you remember the
branch or the PR. It is useless when you only remember the *topic* — "the
session where I fixed the flaky auth retry" — but not which branch or PR it
lived on. And even when you reach for words, you reach for the *wrong* ones —
you type "auth retry bug" for a session that only ever said "login token kept
expiring on 401." Pure keyword search misses that; pure meaning search misses
exact tokens like an error code or a SHA. So we want **both, blended** — that
is the design here.

We already save the **full transcript** locally (`src/storage/local.ts`,
under `~/.respawn/transcripts/`) plus rich metadata per session
(`SavedSession`: repo, branch, sha, agent, sessionId, savedAt, pr). So the raw
material for content search is already on disk. We are one index away from
"find the session by what it was about."

## Non-goals

- No change to the resume mechanics (`claude --resume`, `codex resume`, the
  `respawn/pr-<number>` SHA fallback). Search only helps you *find* the
  session; resume is unchanged.
- No cloud service, no account, no telemetry. The local-only guarantee in the
  README ("does not upload transcripts ... or phone home") stays true by
  default. See the embedder section for the one opt-in exception.

## Feature 1 — Hybrid search

**Hybrid from the start.** Every query runs through *both* a semantic ranker
(embeddings, for meaning/synonyms/paraphrase) and a fuzzy keyword ranker (for
exact tokens — error codes, SHAs, function names, branch fragments), and the
two result lists are fused into one ranking. This is not semantic-only with
fuzzy bolted on later; both are v1, because the common failure mode is typing a
synonym of a word that *is* in the transcript — semantic catches the synonym,
fuzzy catches the literal hit, and fusion surfaces whichever is right.

### Surface (both)

1. **`respawn search "<natural language query>"`** — a dedicated command that
   returns a ranked list of sessions with a short matched snippet, score, and
   the branch/PR/agent/date for each. This is the explicit, predictable entry
   point.
2. **Hybrid fallback on bare `respawn <arg>`** — when `<arg>` matches no branch
   and no PR in the index, instead of failing, fall back to a hybrid search and
   show the top matches so the user can pick one to resume. This makes the
   existing command "do the right thing" when you typed a topic (or a synonym
   of a word in the transcript) instead of a branch.

The fallback must be clearly labelled in output ("no branch/PR matched —
showing closest sessions by topic") so it never silently resumes the wrong
session. Exact-key resume always wins; semantic is only reached on a miss.

### How it works

At **save time** (the autosave hook / `respawn save`), after the transcript is
written, compute embeddings for the transcript and store them keyed by
`sessionId`. Long transcripts are **chunked** (per-message or sliding window);
each chunk gets a vector. We keep the best-scoring chunk per session at query
time, and surface that chunk as the snippet.

At **query time**, two rankers run over the same chunks:

- **Semantic ranker** — embed the query with the same model, score the query
  vector against stored chunk vectors with cosine similarity.
- **Fuzzy/keyword ranker** — score the query tokens against the chunk text
  (BM25-style or a fuzzy matcher such as `fuse.js`). No model, no embeddings
  needed; runs on the raw chunk text we already store.

The two ranked lists are **fused** into one. Default: **reciprocal rank fusion
(RRF)** — robust, scale-free, no score-normalization tuning, and it does not
care that cosine scores and BM25 scores live on different scales. A weight knob
(lean semantic vs lean keyword) can come later; RRF is a good default with no
tuning. Sessions are ranked by their best fused chunk, and that chunk is the
snippet we surface.

At this scale (hundreds to low thousands of sessions) a brute-force in-memory
cosine scan plus an in-memory keyword pass is well under ~50ms combined and
needs **no vector database** and no daemon. If the corpus ever grows past that,
the storage interface below leaves room to swap in `sqlite-vec` (and SQLite FTS
for the keyword side) without touching callers.

### Storage

Add a sibling index so we never risk the integrity of `index.json`:

```
~/.respawn/embeddings.json     # or embeddings/<sessionId>.json per session
```

Each record stores: `sessionId`, the `model` id and `dim` used, and the chunk
vectors (+ chunk offsets so we can render the snippet). Same permission model
as transcripts: `0700` dir, `0600` files.

Storing `model` + `dim` is load-bearing: if the embedder changes, the stored
vectors are no longer comparable. On a model mismatch, `respawn search` detects
it and tells the user to run a reindex rather than returning garbage rankings.

### New / changed modules

- `src/search/embedder.ts` — an `Embedder` interface: `embed(texts: string[])
  => Promise<number[][]>`, plus `id` and `dim`. (See "Embedder" below.)
- `src/search/index-embeddings.ts` — read/write the embeddings store; chunking;
  cosine ranking. Mirrors the shape of `src/index-file.ts`.
- `src/search/keyword.ts` — the fuzzy/keyword ranker over chunk text
  (BM25-style or `fuse.js`). No model dependency.
- `src/search/hybrid.ts` — runs both rankers and fuses them (RRF); the single
  entry point `search` and `dashboard` both call.
- `src/commands/search.ts` — the `respawn search` command.
- `src/commands/reindex.ts` — `respawn reindex`, to embed transcripts that were
  saved before this feature existed (backfill) or after a model change.
- Hook embedding into the existing save path (`src/commands/save.ts` /
  `autosave.ts`) so new sessions are indexed automatically.

### Embedder — pluggable, local default (decision: Option B)

A single `Embedder` interface with **a local implementation as the default**,
and an **opt-in** remote implementation behind an env var (e.g.
`RESPAWN_EMBED=local|voyage|openai`, key from env).

- **Local (default):** a small CPU model via `@xenova/transformers` (or
  `fastembed`), e.g. `bge-small-en-v1.5` / `all-MiniLM-L6-v2`. Stays fully
  offline after a **one-time model download** (~30–90MB), cached under
  `~/.respawn/models/` with the usual `0700/0600` perms. The transformers
  dependency is a **lazy import**, loaded only when `search`/`reindex` runs, so
  the rest of the CLI stays fast and light.
- **Opt-in remote:** higher-quality API embeddings for users who want them and
  don't need offline. Off unless explicitly configured.

Tradeoffs that drove Option B:

| | Local (default) | Opt-in remote |
| --- | --- | --- |
| Privacy / "no phone home" | preserved | broken *only if user opts in* |
| Offline | works | dead |
| Setup | one-time model download | API key + cost |
| Quality | good enough for "find my session" | best |
| Dependency weight | onnxruntime (lazy-loaded) | just an HTTP client |

Honesty requirements for Option B:
- The README's "does not phone home" line gets a precise caveat: local by
  default; sends text to a third party **only** when the user sets the remote
  env var.
- The **one-time model download** must be announced on first run
  ("downloading embedding model (~80MB, one time, cached locally, not
  uploaded)…") so it is never mistaken for telemetry.
- The stored `model`+`dim` guard forces a reindex when the embedder changes, so
  local and remote vectors are never mixed.

## Feature 2 — Local dashboard

A `respawn dashboard` (working name) command that starts a **local-only** web
server (bound to `127.0.0.1`, ephemeral port, opens the browser) for people who
would rather see and click than type. It is a thin view over the same local
index + embeddings — it introduces no new source of truth and no network
exposure.

What it offers that the CLI can't:
- A **search box** (semantic) with ranked results shown as cards: matched
  snippet, score, branch/PR, agent, date.
- **Transcript preview** in-page before you commit to resuming.
- **Resume** action that shells out to the exact same resume path the CLI uses
  (no second implementation of resume logic).
- At-a-glance context: branch, PR link, commit SHA, agent, saved-at.

Constraints:
- Bind to loopback only; never `0.0.0.0`. No auth needed because it is not
  reachable off-box, but it must refuse to bind to a non-loopback interface.
- Read-only over the index by default; the only mutating action is "resume,"
  which runs the existing command.
- Keep it optional and lazily-served so it doesn't bloat the core CLI install.

(UI layout/mockups intentionally deferred — to be worked through visually
before any frontend code is written.)

## Rollout / sequencing

1. Chunking + keyword ranker (`src/search/keyword.ts`) over the transcripts we
   already store — works with **zero** new heavy deps.
2. `Embedder` interface + `LocalEmbedder`, embeddings store, cosine ranker.
3. `src/search/hybrid.ts` — fuse the two (RRF). This is the v1 search core.
4. `respawn reindex` (backfill embeddings) and embed-on-save wiring.
5. `respawn search` command + semantic/hybrid fallback on bare `respawn <arg>`.
6. Opt-in remote embedder behind env var + README caveat.
7. `respawn dashboard` over the now-stable hybrid core.

Hybrid is the v1 target (steps 1–5 ship together), not a phased "semantic
later." Steps 1–2 are ordered only so the keyword half — which needs no model —
is provably working before the embedding half lands; the released feature does
both. Because keyword ranking needs no embeddings, search **degrades
gracefully**: if a session has no vectors yet (e.g. mid-backfill, or a model
mismatch), it still ranks on keywords instead of disappearing. The dashboard
sits last because it is a view over a search core that should already be proven
by CLI.

## Open questions

- Chunking granularity: per-message vs fixed-token sliding window — pick after
  measuring on real transcripts.
- Fusion: RRF (default) vs a tunable semantic/keyword weight — start with RRF,
  add a weight knob only if real queries need it.
- Where the opt-in remote config lives (env var only vs a config file in
  `~/.respawn/`).
- Whether `reindex` should run incrementally on each save or only on demand.
