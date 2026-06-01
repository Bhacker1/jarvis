# health/ingest/ — Apple Health ingestion (Phase 4)

Memory-safe pipeline (critical on 16GB):

1. User drops `export.zip` on `/health` → streamed to `~/.jarvis2/uploads/`.
2. Streaming unzip of the `export.xml` entry (yauzl) — never fully decompressed.
3. `saxes` SAX parser reads `<Record>` **attributes only**.
4. Accumulate a bounded `(metric, day)` rollup map (KB, not file size).
5. Periodic upsert into `health_metrics` (`ON CONFLICT(metric, day)`).

RSS must stay flat regardless of file size. Not wired in Phase 1.
