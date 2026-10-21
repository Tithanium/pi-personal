import os
p = os.path.expanduser(r"~\.pi\agent\VERIFIED_FACTS.md")
b = open(p, "rb").read()
pairs = [
(b'20. **[MAJOR] [2026-10-21] SQLite byte-vs-char trap**: length(TEXT) counts chars AND stops at the first NUL (masked the 441 MB rag.db text column as "39 MB") -> sum bytes with octet_length(); cmd: node <db probe> SELECT sum(length(chunk_content)) a, sum(octet_length(chunk_content)) b FROM chunks -> 39167313 vs 441004381',
 b'20. **[MAJOR] [2026-10-21] SQLite byte-vs-char trap**: length(TEXT) counts chars AND stops at the first NUL (hid rag.db 441 MB of text as "39 MB") -> always sum bytes with octet_length(); cmd: node <probe> SELECT sum(length(chunk_content)), sum(octet_length(chunk_content)) FROM chunks -> 39167313 / 441004381'),
(b'26. **[MAJOR] [2026-10-21] pi-local-rag BINARY GUARD**: Ansys .rst RESULTS files collide with the reStructuredText ext (one 271,581,184 B file became 10,568 junk chunks = 402 MB = 29% of rag.db) -> acceptable() enforces TEXT_MAX_BYTES=50_000_000 + 8 KB NUL sniff (constants.ts/chunking.ts, warn line "RAG skipped binary-looking file"); sanity: sum(octet_length(chunk_content)) should stay ~39 MB; cmd: node tmp/postcheck.mjs -> chunks 25292 / 39031990 B',
 b'26. **[MAJOR] [2026-10-21] pi-local-rag BINARY GUARD**: Ansys .rst RESULTS files collide with the reStructuredText ext (one 271,581,184 B file -> 10,568 junk chunks = 402 MB = 29% of rag.db); rule: acceptable() enforces TEXT_MAX_BYTES=50_000_000 + 8 KB NUL sniff in constants.ts/chunking.ts - sanity cmd: node tmp/postcheck.mjs -> chunks 25292 / text 39031990 B'),
(b'27. **[MAJOR] [2026-10-21] pi-local-rag rag.db maintenance state**: auto_vacuum=INCREMENTAL, 175,022,080 B (files 5434 / chunks 25292, integrity ok) since the 2026-10-21 compact; VACUUM ALONE NEVER SHRANK IT (dense pages, freelist 0) - bloat was 402 MB junk text x2 + FTS tombstones -> after mass chunk deletes run INSERT INTO chunks_fts(chunks_fts) VALUES(rebuild) then VACUUM; backups kept: rag.db.bak_phasec-*, rag.db.bak_canary-20261019; cmd: Get-Item $HOME\\.pi\\rag\\rag.db -> Length 175022080',
 b'27. **[MAJOR] [2026-10-21] pi-local-rag rag.db state**: auto_vacuum=INCREMENTAL, 175,022,080 B (2026-10-21 compact; backups rag.db.bak_phasec-* + canary kept); VACUUM alone NEVER shrinks it - after mass chunk deletes run INSERT INTO chunks_fts(chunks_fts) VALUES(rebuild) then VACUUM - cmd: Get-Item $HOME\\.pi\\rag\\rag.db -> Length 175022080'),
]
for o, n in pairs:
    if b.count(o) != 1:
        raise SystemExit("TRIM ANCHOR FAIL count=%d start=%r" % (b.count(o), o[:60]))
    b = b.replace(o, n, 1)
open(p, "wb").write(b)
print("trimmed OK, bytes now", len(b))
