"""Negative control for audit_session_errors.py.

Copies the skill to %TEMP%, deletes the five rules that were added because of the
gap report, and runs the copied audit there. It MUST report those five families
as gaps -- otherwise the audit is a rubber stamp and the "0 gaps" result above
means nothing.
"""
import io
import os
import shutil
import subprocess
import sys
import tempfile

SRC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
NEG = os.path.join(tempfile.gettempdir(), "fc_skill_neg")
MARKERS = ["getNumChildren", "__FreeCADConsole__", "normcase", "addExternal",
           "assert old in s"]

if os.path.isdir(NEG):
    shutil.rmtree(NEG)
shutil.copytree(SRC, NEG, ignore=shutil.ignore_patterns("__pycache__"))

stripped = 0
for root, _d, files in os.walk(NEG):
    for name in files:
        if not name.endswith(".md"):
            continue
        p = os.path.join(root, name)
        text = io.open(p, encoding="utf-8").read()
        lines = text.split("\n")
        keep = []
        for line in lines:
            if any(m in line for m in MARKERS):
                stripped += 1
                continue
            keep.append(line)
        io.open(p, "w", encoding="utf-8", newline="\n").write("\n".join(keep))

print("negative copy: %s (%d rule line(s) removed)" % (NEG, stripped))
res = subprocess.run([sys.executable, os.path.join(NEG, "scripts",
                                                   "audit_session_errors.py")],
                     capture_output=True, text=True, encoding="utf-8", errors="replace")
tail = [l for l in res.stdout.split("\n") if "family(ies) with" in l or l.startswith("RESULT")]
print("\n".join(tail))
print("exit:", res.returncode)
print("NEG RESULT:", "OK (the audit caught the removal)"
      if res.returncode == 1 else "BROKEN (audit passed a stripped skill)")
