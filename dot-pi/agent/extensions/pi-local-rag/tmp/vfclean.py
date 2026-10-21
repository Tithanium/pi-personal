import os
p = os.path.expanduser(r"~\.pi\agent\VERIFIED_FACTS.md")
b = open(p, "rb").read()
pairs = [
(b"backups rag.db.bak_phasec-* + canary kept",
 b"only backup: rag.db.bak_phasec-* (canary deleted 2026-10-21)"),
(b"backup `rag.db.bak_canary-20261019`",
 b"canary backup deleted 2026-10-21"),
]
for o, n in pairs:
    c = b.count(o)
    if c != 1:
        raise SystemExit("ANCHOR FAIL count=%d for %r" % (c, o[:50]))
    b = b.replace(o, n, 1)
open(p, "wb").write(b)
print("OK, bytes", len(b))
