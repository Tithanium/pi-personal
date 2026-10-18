# RAG Landscape 2024–2026 — What Is Demonstrably Working (for a LOCAL, agent-embedded hybrid RAG)

Research date: **2026-10-17**. All fetches via PowerShell `Invoke-RestMethod` / `Invoke-WebRequest -UseBasicParsing`.
Endpoints verified working: `export.arxiv.org/api/query` (Atom), `api.github.com/search/repositories` + `/repos`,
`hn.algolia.com/api/v1/search` + `/api/v1/items`, `huggingface.co/api/models`, Anthropic / Microsoft / Qdrant /
hamel.dev / LlamaIndex public pages, `blog.khaledalam.net`.
Failed fetches are logged in §4 (FETCH-FAILED entries). Every claim below carries the URL it came from.

**Pipeline under review** (given, internal): single machine, SQLite FTS5 BM25 + sqlite-vec vector blend in
`search.ts`, ~1 GB index, optional cross-encoder reranker in tests only, retrieved context injected into the LLM
prompt at each user message; corpora = fedoo FE-library docs + ANSYS APDL docs (identifier-dense technical text).
Internal signal: `Doc_tech_ANSYS/okf/log.md:6` — the only observed RAG failure mode so far was **coverage**
(missing `SFL` concept file), not ranking.

---

## 1. RANKED LIST — best fit first for this pipeline

### #1 — Hybrid BM25 + dense fusion + cross-encoder rerank: **confirmed SOTA open baseline; your architecture is already the winner — productionize it, don't replace it**

**Verdict.** The BEIR authors' own conclusion (18 datasets, 10 retriever families incl. lexical, sparse, dense,
late-interaction, re-ranking) is that *"BM25 is a robust baseline and re-ranking and late-interaction-based models
on average achieve the best zero-shot performances, however, at high computational costs"* — i.e. BM25+rerank is
still the quality ceiling of the zero-shot world, and plain dense alone is *not* better
(https://arxiv.org/abs/2104.08663). The best-documented production ablation of 2024–2026, Anthropic's Contextual
Retrieval, shows exactly this stack winning: Contextual Embeddings + Contextual BM25 reduce failed retrievals by
**49%**, and adding a reranker on top of the top-150 candidates → top-20 reaches **67%**
(https://www.anthropic.com/news/contextual-retrieval). That post also prescribes the exact operating point your
pipeline should copy: retrieve ~150 candidates, rerank, keep top ~20, and they found **20 chunks** the most
performant payload (same URL). Adoption evidence (fetched 2026-10-17): `cross-encoder/ms-marco-MiniLM-L6-v2`
77.4M downloads (https://huggingface.co/api/models/cross-encoder/ms-marco-MiniLM-L6-v2),
`BAAI/bge-reranker-v2-m3` 15.7M (https://huggingface.co/api/models/BAAI/bge-reranker-v2-m3),
`BAAI/bge-m3` 31.9M (https://huggingface.co/api/models/BAAI/bge-m3) — rerankers are not niche, they are the
default. BGE-m3 remains the one-model answer for dense+sparse(+multi-vector) over 8k tokens and 100+ languages,
trained precisely so the three retrieval modes' scores can be fused (https://arxiv.org/abs/2402.03216).

**Cost/complexity:** low for you — the cross-encoder already runs in tests; no new infrastructure. Reranking 150
short chunks on CPU is milliseconds-to-~1 s depending on model.

**Concrete change to current pipeline:** promote the cross-encoder from tests to the default path in `search.ts`:
FTS5 top-N UNION vec top-N → RRF fusion → rerank → keep top ~20; persist every stage's candidate IDs+scores into
SQLite per injected message so ranking regressions are measurable.

---

### #2 — Contextual Retrieval (contextual chunk preambles at index time): **the largest measured, cheapest single gain available to you**

**Verdict.** Anthropic's ablation is the clearest 2024 number set in the field: naive RAG without the fix fails
retrieval on about half of their eval queries; prepending a short LLM-written context paragraph to each chunk at
index time cuts failed retrievals by **49%**, and with reranking by **67%** — on top of an already-hybrid
BM25+embedding system (https://www.anthropic.com/news/contextual-retrieval). Crucially this is *index-time only*:
zero runtime latency, zero change to your fusion logic. It directly addresses your observed failure mode (recall
/ coverage — `Doc_tech_ANSYS/okf/log.md:6`), because a chunk about `SFL` that no query-side wording matched gets
an explicit, queryable prelude ("this section of the APDL command reference covers SFL ..."). The same post also
confirms the keep-it-whole threshold: **below ~200k tokens, just put the corpus in the prompt** — a fair
ceiling neither of your corpora is under (§2, entry (e) math).

**Cost/complexity:** one-time O(N chunks) LLM pass + re-embedding; for ~1 GB of text (order 10⁵ chunks) this is
hours of local-LLM time or a modest API bill, run once and re-run only on corpus change. No new components.

**Concrete change:** in the indexer, store a `context` column per chunk (LLM-generated prelude from
doc-title/section/surrounding text), concatenate it into the FTS5 indexed text and into the embedded string.
Keep original text for display.

---

### #3 — Recall-first evaluation for an agent's retrieval (the 2024–2026 coding-agent evidence): **you cannot improve what your pipeline has never measured**

**Verdict.** The freshest hard evidence on RAG *inside AI coding assistants* says two things consistently.
(1) No retrieval family dominates: Agent Retrieval Bench (427 samples, 25 repos, 7.9M chunks) found
Qwen3-Embedding-4B best on MRR, Qwen3-Embedding-8B best on Recall@20, and **RepoMap best budgeted context
yield at 8K tokens**, with different winners per task; harvested agent trajectories **miss every gold file on
27–35% of samples** (https://arxiv.org/abs/2607.24882). (2) Agent scaffolding barely moves retrieval quality:
ContextBench (1,136 issue-resolution tasks, 66 repos, 8 languages) reports only *marginal* gains from
sophisticated scaffolding and that LLMs "consistently favor recall over precision"
(https://arxiv.org/abs/2602.05892). CORE-Bench (180K queries) shows a **sharp drop from traditional code search
to agentic code retrieval**, and that supervised fine-tuning of existing embeddings still helps a lot — i.e. the
problem is genuinely unsolved, so no magic is transferable (https://arxiv.org/abs/2606.11864). Read together with
your OKF log (coverage, not ranking, was the only recorded failure): your pipeline's first deliverable is a
numbers harness, not a new retrieval architecture.

**Cost/complexity:** low (a few evenings), no dependencies.

**Concrete change:** hand-build ~50–100 real queries from your APDL/fedoo sessions with gold chunk IDs; add a
test that scores **Recall@k and MRR for each stage in isolation** (BM25 alone / dense alone / fusion / +rerank)
in `search.ts`'s tests. That single measurement tells you whether budget should go to #4 (ColBERT) or #5
(summaries) — today it is undecidable.

---

### #4 — Late interaction, ColBERTv2 / ModernColBERT: **real quality gains, practical only as a bounded experiment — index footprint is the risk on a 1 GB local corpus**

**Verdict.** Late-interaction's quality is not disputed: BEIR ranks it (with re-ranking) at the top of zero-shot
averages (https://arxiv.org/abs/2104.08663); ColBERTv2 reached SOTA within and outside its training domain while
cutting late-interaction's index footprint **6–10×** with residual compression — proof the footprint problem is
the technology's historical weak point (https://arxiv.org/abs/2112.01488). 2025-era engineering evidence is
striking: on the reasoning-heavy BRIGHT benchmark a late-interaction model scored **19.61 vs 12.31** for a dense
model with the same backbone/training data, and 150M-param Reason-ModernColBERT beat 7B dense models
(https://hamel.dev/notes/llm/rag/p4_late_interaction.html). Practical stack status (fetched 2026-10-17):
`AnswerDotAI/RAGatouille` — 3,972 stars but last push 2025-05-17 (aging) (https://github.com/AnswerDotAI/RAGatouille);
`lightonai/pylate` — 897 stars, last push 2026-07-23 (active) (https://github.com/lightonai/pylate).

**Cost/complexity:** medium-high locally: a ColBERT index stores one 128-d vector *per token per chunk*, so a 1 GB
corpus yields a multi-GB index (per-token footprint follows from the design ColBERTv2 compresses 6–10× —
https://arxiv.org/abs/2112.01488), plus a non-trivial encoder pass at query time. Management/maintenance of
RAGatouille is a demonstrated software-risk (dates above).

**Concrete change:** **do not switch now.** Once #3's eval exists, run pylate (or `google/colbert`-family) as a
*dense-stage competitor inside the test harness only* — three-way compare vs your current embedding; flip only if
its Recall@20 gain over fusion is >~5 pts. BM25 stage stays regardless (BEIR, above).

---

### #5 — Multi-stage / hierarchical summary retrieval (RAPTOR-class): **measured gains exist but the 2025 replication says they evaporate at matched budgets — take the cheap slice only**

**Verdict.** RAPTOR (recursive embed→cluster→summarize tree) reports **+20% absolute on QuALITY** coupled with
GPT-4 over prior SOTA — a real, published gain on multi-step reasoning QA (https://arxiv.org/abs/2401.18059).
But the controlled 2025 study "Stronger Baselines for RAG with Long-Context LMs" tested RAPTOR and ReadAgent
against simple DOS-RAG (retrieve-then-read preserving document order) under *matched token budgets* and found
**DOS RAG consistently matches or outperforms the intricate methods**, explicitly recommending future work prove
that added complexity pays (https://arxiv.org/abs/2506.03989). CRAG, the field's hardest factual-QA benchmark,
shows why people keep trying: LLMs alone ≤34%, naive RAG only lifts that to 44%, and the *best industry RAG
systems answer just 63% without hallucination* (https://arxiv.org/abs/2406.04744). Net: summary layers help
specifically when queries span multiple chunks; they are not a universal upgrade.

**Cost/complexity:** full RAPTOR = two+ rounds of LLM calls over the whole corpus for clustering/summarization.
Cheap slice = one summary line per file/section.

**Concrete change:** index, alongside each chunk: (i) the file's own name/path and (ii) a one-sentence section
summary as *extra FTS5 rows / vec rows* with a boost factor — a mini hierarchical index for the price of one
indexing pass. Defer the recursive tree until #3's eval shows cross-chunk summary queries failing.

---

### #6 — GraphRAG-family (Microsoft GraphRAG, LightRAG, HippoRAG): **proven only on its own turf — global sensemaking + multi-hop entity chains — which is not your query class; cost is 2–3 orders above vector RAG**

**Verdict.** Microsoft's own paper scopes the win honestly: GraphRAG beats conventional RAG on *global queries*
("what are the main themes in the dataset?") over ~1M-token corpora, measured on **comprehensiveness and
diversity of answers judged by LLMs** — a summarization task, not fact lookup (https://arxiv.org/abs/2404.16130).
Their LazyGraphRAG follow-up makes the trade-off explicit in plain words: *"vector RAG excels for local queries
where the answer resembles the query ... as is typically the case for 'who', 'what', 'when', and 'where'
questions"* — exactly APDL/fedoo command questions — and admits full-GraphRAG indexing economics by stating
LazyGraphRAG's indexing cost "identical to vector RAG and **0.1% of the costs of full GraphRAG**" (⇒ full
GraphRAG ≈ **1000× vector-RAG indexing cost** by their own arithmetic), with query cost >700× higher than
LazyGraphRAG (https://www.microsoft.com/en-us/research/blog/lazygraphrag-setting-a-new-standard-for-quality-and-cost/).
A community cost-estimator for the GraphRAG pipeline prices a single summarized chunk at **$0.17** with
gpt-4-turbo/500 output tokens — scale that by a 1 GB corpus before committing
(https://blog.khaledalam.net/how-i-added-token-llm-cost-estimation-to-the-indexing-pipeline-of-microsoft-graphrag/).
Practitioner signal: HN "Is anyone deploying GraphRAG in prod?" (2024-09-20, 13 points) yields complaints about KG
quality requirements, latency and cost rather than success stories
(https://news.ycombinator.com/item?id=41597587). The adopters are voting with stars though: microsoft/graphrag
36,364 stars, HKUDS/LightRAG 40,185 stars (EMNLP 2025), OSU-NLP-Group/HippoRAG 4,069 stars (NeurIPS'24)
(https://api.github.com/search/repositories?q=GraphRAG
+ https://api.github.com/repos/HKUDS/LightRAG + https://api.github.com/repos/OSU-NLP-Group/HippoRAG). Where
HippoRAG specifically wins: multi-hop QA "**outperforms the state-of-the-art methods ... by up to 20%**", and its
single-step PPR retrieval beats iterative IRCoT while being **10–30× cheaper and 6–13× faster**
(https://arxiv.org/abs/2405.14831). Note HippoRAG's *mechanism* (LLM-extracted KG + Personalized PageRank) also
loses its edge the moment queries stop being entity-linked multi-hop questions.

**Cost/complexity:** highest of everything here — LLM extraction over the corpus, graph store, embedding graph
nodes; plus a maintenance surface your single-machine setup shouldn't take on for command-reference QA.

**Concrete change:** **none now.** The only Graph-flavored idea worth stealing without a graph DB: iterate
victim→neighbour expansion inside SQLite (HNSW is already a graph; a second-pass "more like these top hits"
query) — the trick described in "You Don't Need a Graph DB (Probably)"
(https://hamel.dev/notes/llm/rag/p7-graph-db.html). Re-evaluate only if #3's eval shows multi-hop
"which commands interact with X" queries failing.

---

### #7 — "RAG is dead → long context + context engineering": **steelmanned below; for THIS pipeline it is rejected on arithmetic, except one small slice**

**Verdict (both sides).** *For the long-context side:* Anthropic states plainly that **below ~200k tokens of
knowledge base, just include the whole thing in the prompt** (with caching) — legitimately simpler than RAG
(https://www.anthropic.com/news/contextual-retrieval); the "Stronger Baselines" paper shows simple
retrieve-then-read can match grand multi-stage pipelines (https://arxiv.org/abs/2506.03989); Lost in the Middle
shows even retrieved, stuffed middles are underused (relevant-information "in the middle" degrades —
https://arxiv.org/abs/2307.03172); and industry headlines like "RAG Is Dead, Context Engineering Is King" exist
(tracked in HN search results: https://hn.algolia.com/api/v1/search?query=RAG%20is%20dead&tags=story — the
Latent Space/Chroma entry https://www.latent.space/p/chroma is listed there but was *not fetched here*;
FETCH-FAILED-by-choice, content not verified in this session). Hamel Husain & Ben Clavié's July 2025 rebuttal is
the standard counter-statement: *"Million-token context windows don't change the economics of stuffing
everything into every query"* and naive single-vector RAG is the part that's dead, not retrieval
(https://hamel.dev/notes/llm/rag/not_dead.html). *For the RAG side, with numbers:* NoLiMa extended
needle-in-haystack beyond literal lexical matching and found at 32K context **11 of 13 frontier models fall
below 50% of their short-context baseline** (GPT-4o: 99.3% → 69.7%) — long context ≠ reliable retrieval
(https://arxiv.org/abs/2502.05167); OP-RAG shows answer quality vs stuffed-retrieved-chunks follows an
**inverted-U with a sweet spot below whole-context cost**
(https://arxiv.org/abs/2409.01666).

**Verdict for you:** ~1 GB of text is on the order of 10⁸ tokens — three orders of magnitude past the 200k
wholesale-stuffing ceiling (Anthropic URL above). Long-context is available only as a *post-retrieval* property
(large k, ordered like #5's DOS-RAG best practice: preserve source order), never as a replacement.

**Concrete change:** if any retrieved corpus slice is <200k tokens (e.g. one section of the fedoo docs), offer a
no-retrieval "just include it" mode; otherwise retrieve. Keep insertion order = source order to blunt
Middle-of-Context degradation (https://arxiv.org/abs/2307.03172).

---

## 2. HYPE TO IGNORE — and why it will not help HERE

1. **GraphRAG / a dedicated graph database as your default architecture.** Wins are scoped to *global,
   corpus-level summarization* questions judged on comprehensiveness/diversity (https://arxiv.org/abs/2404.16130)
   — your queries are local, identifier-shaped ("`DL,LINE,,UY`", "`fd.constraint.RigidTie`"), a class Microsoft
   itself assigns to vector/lexical RAG (https://www.microsoft.com/en-us/research/blog/lazygraphrag-setting-a-new-standard-for-quality-and-cost/).
   Rough indexing economics: full GraphRAG ≈ **1000×** vector-RAG indexing cost and **+700×** query cost vs its
   own cheap mode (same URL), ~$0.17 per chunk of summarization
   (https://blog.khaledalam.net/how-i-added-token-llm-cost-estimation-to-the-indexing-pipeline-of-microsoft-graphrag/) —
   on 1 GB that is a full corpus re-extraction bill, re-paid on every doc change. Production sentiment after 2
   years: still skeptical (https://news.ycombinator.com/item?id=41597587). And: *"You don't need a specialized
   graph database ... a knowledge graph can live in a CSV file or Postgres ... HNSW is already graph-based"*
   (https://hamel.dev/notes/llm/rag/p7-graph-db.html). Cheap Shadow-#6 alternative covers whatever marginal gain
   exists.
2. **Self-RAG / CRAG-branded frameworks as infrastructure.** Self-RAG's gains require a **trained model emitting
   reflection tokens** with custom decoding (https://arxiv.org/abs/2310.11511) — that means adopting a 2023-era
   7/13B model or retraining yours; it is not a drop-in for an agent where the *LLM in the loop* can already be
   asked "is this context relevant? re-query". CRAG-the-method's headline numbers live behind a benchmark with
   mock web/KG APIs (https://arxiv.org/abs/2406.04744). The usable idea — **critique then re-retrieve** — is
   ~30 lines in `search.ts` (threshold-triggered second query), costing one extra retrieval only when the first
   pass scores poorly.
3. **"Agentic retrieval" marketing sans numbers.** LlamaIndex's "RAG is dead, long live agentic retrieval" (May
   2025) lists hybrid search, CRAG, Self-RAG, HyDE, rerankers, RAPTOR as "table stakes" but publishes **no
   benchmark deltas** in the post (fetched full text: https://www.llamaindex.ai/blog/rag-is-dead-long-live-agentic-retrieval).
   Your agent is already "agentic" — it decides when to retrieve at each message. Adopt mechanisms (re-query,
   rerank), never the wrapping product.
4. **Bare "context engineering instead of retrieval".** Differential evidence: context-order effects are real
   (https://arxiv.org/abs/2307.03172) and worth engineering — but the interpretable-context claim collapses at
   32K without lexical anchors (https://arxiv.org/abs/2502.05167), and your corpus is ~10⁸ tokens
   (Anthropic's 200k ceiling: https://www.anthropic.com/news/contextual-retrieval).
5. **Pure single-vector dense search as a simplification ("drop BM25, embeddings understand synonyms").** Directly
   contradicted by the benchmark that started this field: dense/sparse models are "computationally more efficient
   but often underperform" re-ranking/late-interaction on zero-shot/OOD data (https://arxiv.org/abs/2104.08663),
   and BM25's exact-token matching is load-bearing for your identifier-heavy corpora — the one internal RAG log
   line you have points at *vocabulary/coverage*, not at dense semantics
   (`Doc_tech_ANSYS/okf/log.md:6`; ident examples `Doc_tech_ANSYS/okf/concepts/conformal-mesh-adjacent-areas.md:1`).
6. **Buying a vector database / search service.** Nothing in the evidence requires it: your exposure (FTS5 +
   sqlite-vec + local reranker) already implements the architecture that BEIR and Anthropic validate; the
   at-scale comparisons are between retrieval *methods*, not vendors (method evidence above; Qdrant's own guide
   frames it as tuning, https://qdrant.tech/articles/hybrid-search/ — fetched, navigation-level content only).

---

## 3. FINAL 3-BULLET ACTIONABLE SHORTLIST

- **Promote the reranker and fix the retrieval loop:** SQL → top-~150 per stage (FTS5 BM25 + sqlite-vec) → RRF
  fusion → cross-encoder rerank → top ~20, preserve source order — the exact operating point measured by Anthropic
  (49%/67% failed-retrieval cuts, 20-chunk optimum; https://www.anthropic.com/news/contextual-retrieval), validated
  as the zero-shot ceiling by BEIR (https://arxiv.org/abs/2104.08663).
- **Add evaluation + contextual preambles before any architecture change:** build a ~50–100 query gold set from
  real APDL/fedoo sessions, report Recall@k per stage (the coding-agent benchmarks show no retrieval family wins
  outright and trajectories miss gold files on 27–35% of samples — https://arxiv.org/abs/2607.24882,
  https://arxiv.org/abs/2602.05892), and close your known *coverage* gap with per-chunk context preambles (49–67%
  failure reduction; https://www.anthropic.com/news/contextual-retrieval).
- **Explicitly do NOT adopt GraphRAG/Self-RAG/agentic-RAG vendors this cycle:** cost is ~1000× at index time and
  their win classes (global summaries, multi-hop KG, controlled eval harnesses) don't match your queries
  (https://www.microsoft.com/en-us/research/blog/lazygraphrag-setting-a-new-standard-for-quality-and-cost/,
  https://arxiv.org/abs/2405.14831, https://arxiv.org/abs/2406.04744, https://hamel.dev/notes/llm/rag/p7-graph-db.html).
  Spend the same time on #1+#2; revisit late-interaction (pylate/ColBERTv2) only as a scored test-harness
  competitor once the eval exists (https://arxiv.org/abs/2112.01488, https://github.com/lightonai/pylate).

---

## 4. FETCH LOG (2026-10-17)

Verified OK: export.arxiv.org (14+ queries), api.github.com (search + repos + 404s), hn.algolia.com (search +
items tree), huggingface.co/api/models, anthropic.com/news/contextual-retrieval,
microsoft.com LazyGraphRAG blog, blog.khaledalam.net, hamel.dev (not_dead, p4, p7), llamaindex.ai blog,
qdrant.tech/articles/hybrid-search/ (nav-level only), ar5iv BEIR (page loads but tables not machine-extractable —
hence BEIR numbers are quoted only from the abstract, not from tables).

- **FETCH-FAILED** https://beir.github.io/ (HTTP 404) — BEIR leaderboard unavailable; no NDCG@10 table numbers are
  asserted in this report for that reason.
- **FETCH-FAILED** https://api.github.com/repos/stanfordnlp/colbert (404) — official ColBERT repo not resolvable
  via API this session; ColBERT claims rest on the paper + hamel.dev/pylate sources instead.
- **FETCH-FAILED** https://api.github.com/repos/Thakur/beir and https://api.github.com/repos/facebookresearch/faiss
  (404, repos moved/renamed) — superseded by https://api.github.com/repos/beir-cellar/beir (2,311 stars, last push
  2025-10-16).
- **NOT FETCHED (listed only):** https://www.latent.space/p/chroma (arrived via HN search listing; content not
  verified in this session).