"""Audit: do the sessions' real FreeCAD failures map onto a rule in this skill?

usage: python audit_session_errors.py [sessions_dir=...] [verbose=1]

Two steps, deliberately independent of each other:

1. MINE the pi session logs for failing tool results (a failure is a traceback /
   non-zero exit / MCP transport error in a `bash`/`powershell`/`mcp__freecad__*`
   result -- file content returned by `read` is NOT a failure, and that noise is
   why this filter is by tool name).
2. MAP each failure to a family, then ask whether the skill tree (SKILL.md +
   references/) contains the rule for that family. A family that recurs and has
   no rule is a gap the next session will pay for again.

Exit 1 when a family with >= 3 occurrences has no matching rule (a real gap),
0 otherwise. `verbose=1` prints the incident that triggered each family.

Why this is a fair test: it does not look at what the skill *intends* to say, it
looks for the words that would have stopped the recorded failure. A rule that is
present but unworded cannot be found by an agent either.
"""
import io
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL_ROOT = os.path.dirname(HERE)
DEFAULT_SESSIONS = os.path.join(os.path.expanduser("~"), ".pi", "agent", "sessions")

SKIP_TOOLS = {"read", "grep", "glob", "ls", "find", "list_mcp_resources"}
EXC = ["Traceback (most recent call last)", "ParserError", "SyntaxError:", "NameError:",
       "AttributeError:", "TypeError:", "KeyError:", "ValueError:", "RuntimeError:",
       "ImportError:", "ModuleNotFoundError:", "FileNotFoundError:", "IndexError:",
       "AssertionError:", "OSError:", "PermissionError:"]

# family -> (regex on "cmd\nerr", rule markers that must appear in the skill tree)
FAMILIES = {
    "coin-scene-graph-api": (
        r"SoSeparator' object has no attribute|SoChildList|SbName|pivy|SoAnnotation"
        r"|attribute 'count'|attribute 'width'",
        [r"getNumChildren", r"SoChildList.*getLength|getLength\(\)", r"SbName|str\(.*SbName"],
    ),
    "gui-viewprovider-api": (
        r"Gui\.Document' object has no attribute|Gui\.DocumentObject"
        r"|ViewProvider\w*' object has no attribute|App\.Material' object has no attribute",
        [r"hasattr", r"ViewObject|ViewProvider"],
    ),
    "app-document-api": (
        r"App\.Document' object has no attribute|App\.Part' object has no attribute"
        r"|DocumentObject' object has no attribute 'Shape'|not subscriptable"
        r"|has no attribute 'getObjects'",
        [r"isSaved\(\)", r"\.Objects|\.getObject\("],
    ),
    "console-cannot-be-hooked": (
        r"__FreeCADConsole__",
        [r"__FreeCADConsole__.*AddObserver|AddObserver.*__FreeCADConsole__"],
    ),
    "headless-has-no-gui": (
        r"FreeCADGui' has no attribute 'getMainWindow'|module 'FreeCADGui' has no attribute",
        [r"getMainWindow", r"freecadcmd"],
    ),
    "opening-is-app-side": (
        r"no attribute 'Open'|no attribute 'openDocument'|no attribute 'listViews'"
        r"|no attribute 'getUserHomeDir'",
        [r"FreeCAD\.openDocument"],
    ),
    "sketch-attachment-external-geometry": (
        r"no attribute 'Support'|add external shape element|ExternalGeometry|ExternalGeo",
        [r"AttachmentSupport", r"addExternal"],
    ),
    "feature-chain-cloning": (
        r"GeoFeatureGroup|shape is invalid|Null shape|no 5 deg face|BB\.resolve|\.Profile,"
        r"|Originals|copyObject",
        [r"copyObject|Part::Mirroring", r"Originals"],
    ),
    "document-name-collision": (
        r"Unknown document|already open|duplicate",
        [r"getDocument", r"normcase"],
    ),
    "file-locked-by-open-document": (
        r"read-only|WinError 5|PermissionError|Unable to save document",
        [r"closeDocument|read-only|permission"],
    ),
    "rpc-link-down": (
        r"Error executing tool|WinError 10061|Failed to execute code",
        [r"9875", r"RPC"],
    ),
    "powershell-cannot-patch-source": (
        r"ParserError|unterminated string literal|Parenth.se fermante"
        r"|Sp.cification de fichier manquante|Expression manquante",
        [r"PowerShell|heredoc", r"assert .* in s|old in s"],
    ),
    "screenshot-mechanics": (
        r"saveImage|grab|0-byte|blank image|already deleted",
        [r"saveImage", r"getMainWindow\(\)\.grab"],
    ),
    "export-needs-the-right-exporter": (
        r"Part\.export|WinError 2|STL",
        [r"Mesh\.export"],
    ),
    "expression-or-varset-silently-wins": (
        r"ExpressionEngine|VarSet",
        [r"setExpression", r"VarSet"],
    ),
    "mirroring-from-python": (
        r"Mirrored|Mirroring",
        [r"Part::Mirroring"],
    ),
}


def classify(tool, text):
    low = text.lower()
    if tool in SKIP_TOOLS:
        return False
    for exc in EXC:
        if exc.lower() in low:
            return True
    if "error executing tool" in low or "failed to execute code" in low:
        return True
    if re.search(r"exit code [1-9]\d*", low):
        return True
    return False


def incidents(sessions_dir):
    out = []
    for root, _dirs, files in os.walk(sessions_dir):
        for name in files:
            if not name.endswith(".jsonl"):
                continue
            path = os.path.join(root, name)
            calls = {}
            with io.open(path, encoding="utf-8", errors="replace") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except Exception:
                        continue
                    if rec.get("type") != "message":
                        continue
                    m = rec["message"]
                    role, content = m.get("role"), m.get("content")
                    if not isinstance(content, list):
                        continue
                    if role == "assistant":
                        for part in content:
                            if part.get("type") == "toolCall":
                                args = part.get("arguments") or {}
                                txt = ""
                                for k in ("command", "code", "path", "filePath"):
                                    if isinstance(args.get(k), str):
                                        txt = args[k]
                                        break
                                calls[part.get("id")] = (part.get("name", "?"), txt)
                    elif role == "toolResult":
                        text = " ".join(p.get("text", "") for p in content
                                        if isinstance(p, dict))
                        tool = m.get("toolName", "?")
                        if classify(tool, text):
                            cmd = calls.get(m.get("toolCallId"), ("?", ""))[1]
                            out.append({"tool": tool, "text": cmd + "\n" + text,
                                        "err": text[:300]})
    return out


def skill_text():
    chunks = []
    for root, _dirs, files in os.walk(SKILL_ROOT):
        if "__pycache__" in root:
            continue
        for name in files:
            if name.endswith(".md"):
                p = os.path.join(root, name)
                chunks.append((os.path.relpath(p, SKILL_ROOT),
                               io.open(p, encoding="utf-8", errors="replace").read()))
    return chunks


def main():
    argv = sys.argv[1:]
    sessions = DEFAULT_SESSIONS
    verbose = "verbose=1" in argv
    for a in argv:
        if a.startswith("sessions="):
            sessions = a.split("=", 1)[1]
    inc = incidents(sessions)
    docs = skill_text()

    print("sessions dir : %s" % sessions)
    print("failing tool results : %d" % len(inc))
    print("skill files scanned  : %d (%d chars)" %
          (len(docs), sum(len(t) for _, t in docs)))
    print()
    head = "%-38s %5s  %-7s %s" % ("family", "hits", "verdict", "where the rule lives")
    print(head)
    print("-" * len(head))

    gaps = []
    for family, (pat, markers) in sorted(FAMILIES.items()):
        rx = re.compile(pat)
        hits = [i for i in inc if rx.search(i["text"])]
        where, missing = [], []
        for marker in markers:
            mrx = re.compile(marker, re.I)
            found = [(rel, mrx.search(txt).start()) for rel, txt in docs if mrx.search(txt)]
            if found:
                rel, pos = found[0]
                line = txt_line(docs, rel, pos)
                where.append("%s:%d" % (rel, line))
            else:
                missing.append(marker)
        verdict = "OK" if not missing else ("GAP" if len(hits) >= 3 else "thin")
        if missing:
            gaps.append((family, len(hits), missing))
        print("%-38s %5d  %-7s %s" % (family, len(hits), verdict,
                                      ", ".join(sorted(set(where))) or "-"))
        if missing and verbose:
            print("      missing marker(s): %s" % "; ".join(missing))
            for i in hits[:2]:
                print("      hit: %s" % re.sub(r"\s+", " ", i["err"])[:220])
    print()
    hard = [(f, n, m) for f, n, m in gaps if n >= 3]
    soft = [(f, n, m) for f, n, m in gaps if n < 3]
    print("%d family(ies) with >=3 recorded failures and NO rule: %s" %
          (len(hard), ", ".join("%s(%d)" % (f, n) for f, n, m in hard) or "none"))
    if soft:
        print("%d family(ies) with 1-2 failures and no rule (accepted): %s" %
              (len(soft), ", ".join("%s(%d)" % (f, n) for f, n, m in soft)))
    print()
    print("RESULT: %s" % ("PASS" if not hard else "FAIL"))
    sys.stdout.flush()
    return 0 if not hard else 1


def txt_line(docs, rel, pos):
    txt = dict(docs)[rel]
    return txt.count("\n", 0, pos) + 1


sys.exit(main())
