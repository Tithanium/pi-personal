"""Verify the merged skill tree: every file it names exists, and no dead paths.

usage: python check_tree_links.py
exit 0 = all links resolve, 1 = at least one broken reference.
"""
import io
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BAD = []
N = 0

md_files = []
for root, _d, files in os.walk(ROOT):
    if "__pycache__" in root:
        continue
    for f in files:
        if f.endswith(".md"):
            md_files.append(os.path.join(root, f))

LINK = re.compile(r"`((?:\.\./)?(?:references|scripts)/[A-Za-z0-9_\-./]+\.(?:md|py))`")
BARE = re.compile(r"`([a-z0-9_\-]+\.md)`")

for p in md_files:
    txt = io.open(p, encoding="utf-8", errors="replace").read()
    base = os.path.dirname(p)
    for m in LINK.finditer(txt):
        rel = m.group(1).replace("../", "")
        # pi's convention: paths in a skill are resolved against the skill dir
        # (the parent of SKILL.md), i.e. against ROOT -- not against the file.
        target = os.path.normpath(os.path.join(ROOT, rel))
        N += 1
        if not os.path.exists(target):
            BAD.append("%s: missing %s" % (os.path.relpath(p, ROOT), rel))
    for m in BARE.finditer(txt):
        rel = m.group(1)
        if rel in ("SKILL.md",):
            continue
        target = os.path.join(base, rel)
        if os.path.exists(target) or os.path.exists(os.path.join(ROOT, "references", rel)):
            N += 1
        else:
            BAD.append("%s: bare reference %s not found" % (os.path.relpath(p, ROOT), rel))

# every script mentioned in the tables must be a real file
for m in re.finditer(r"`scripts/([a-z0-9_]+\.py)`", "".join(
        io.open(p, encoding="utf-8", errors="replace").read() for p in md_files)):
    N += 1
    if not os.path.exists(os.path.join(ROOT, "scripts", m.group(1))):
        BAD.append("scripts/%s missing" % m.group(1))

print("checked %d links across %d markdown files" % (N, len(md_files)))
for b in BAD:
    print("  BROKEN", b)
print("RESULT: %s" % ("PASS" if not BAD else "FAIL"))
sys.exit(0 if not BAD else 1)
