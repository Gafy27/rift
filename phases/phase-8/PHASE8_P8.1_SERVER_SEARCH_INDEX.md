# P8.1: Server search index

Status: draft (2026-11-22).
Depends on the existing commit/push path and the membership and branch-access checks every read route already runs. Adds one table, one indexer, one route. No new service.

## Why

`rift grep` scans file bytes on the server for every query: no index, no ranking, no stemming, no snippets, and a budget that stops early on a big space. That is the right tool for an exact regex and the wrong tool for "where did we write about X".

Research verdict, short version:

- **Postgres full-text search (tsvector + GIN) fits.** Metadata already lives in Postgres, so the index sits beside the access tables and a permission check is a join inside the query, not a filter after the fact. Stemming, phrase search, ranking and `ts_headline` snippets ship in the database. Known limits are fine at Rift's scale: ranking is not BM25, one language config per column, synonym files need server filesystem access a managed host does not give (skip synonyms), and very long files need a cap.
- **Zoekt is the model for branch awareness, not the engine.** It indexes many similar branches cheaply (a branch bitmask per file blob) and answers substring and regex search over code in milliseconds, but it is a separate Go service whose index is ~3.5x the corpus, and it ranks poorly. Steal the idea: index per branch head, reindex only changed paths.
- **Tantivy is the escape hatch.** A Lucene-style embedded Rust library (BM25, segments, mmap) if Postgres ranking or latency ever breaks. No new managed service, but the index lifecycle becomes ours, so not now.
- **Meilisearch, Typesense, Elasticsearch: no.** A second datastore with its own sync pipeline is the top way search breaks in production, and none of them know Rift's branches or access rules.

## Do

### D1: One index table

A `search_index` table: one row per (space, branch, path), holding the head commit it was indexed at, the plain text, and a generated `tsvector` column over that text with a GIN index, plus a `pg_trgm` GIN index on the path. Text is extracted on the server; binary files and files over a size cap get no row, only a skipped marker, so search can say "3 files not indexed" instead of lying by silence.

### D2: Index on push, changed paths only

The commit and push handlers enqueue the changed paths (created, modified, deleted) for their branch. An indexer reads each file's text, upserts the row with the new head commit, and deletes rows for removed paths and deleted branches. Indexing is idempotent per (space, branch, path): a retried or doubled job lands on the same row. A failed index never fails the push; the row just lags, and search reports the commit it searched.

### D3: One ranked search route

`GET /v1/spaces/{space}/search?q=&branch=&path=&limit=`:

- Parses `q` with `websearch_to_tsquery` (plain words, quoted phrases, `-` exclusion), never raw `to_tsquery` on user text.
- Ranks with `ts_rank_cd`, path match outranking body match (path lexemes weighted higher).
- Builds snippets with `ts_headline` on the top N rows only, never over the whole match set.
- `branch` defaults to the space's default branch; `path` is a prefix filter. `limit` is small by default.
- The response carries the indexed head commit per hit, so a reader can pin a `REF:path` read to exactly what was searched.

### D4: Access control inside the query

The route runs the same read check as `rift cat`, then filters in SQL: memberships see the branches their role may read, and an agent key sees only its own space and its own branch namespace. A file a caller cannot read contributes no row, no snippet, and no count. Snippets are generated after the access filter, never before.

### D5: Honest degradation

If the index is empty or behind for a branch, the route still answers, reports the indexed commit, and suggests `rift grep` for an exact scan. Search never silently returns nothing because the indexer is down.

## Done when

- Push a markdown file to a branch, search a different form of a word in it ("running" against "run"), and get a ranked hit with a snippet in about a second, on a space where `rift grep` hits its budget.
- An agent key scoped to its own branch namespace gets zero rows and zero counts from other branches and other spaces, even when the text matches there.
- A deleted or renamed file stops appearing after the push; a force-updated branch reindexes its changed paths.
- Binary and oversized files are reported as not indexed, and `rift grep` still finds them.
- A failed indexer never fails a push, and a search during the outage says which commit it searched.
