/* Conformance test for /convert_jsonl_conv (index.ts).
 *
 * GROUND TRUTH = the session .jsonl itself (NOT jsonl_to_messages.py, which
 * still drops session-metadata lines via its CONTENT_TYPES filter).
 *
 * Contract under test, for EVERY real session .jsonl x both modes:
 *   1. every non-empty, JSON-object line produces EXACTLY ONE output file
 *      (no record-type filtering);
 *   2. filename = {index}_line{jsonl line}_{type}[_{qualifier}][_{id}]{.txt|.json};
 *   3. --json mode round-trips each file back to the EXACT source record
 *      (deep-equal); readable mode heads each file with "[line N] [label]";
 *   4. the command registers as /convert_jsonl_conv (handler wired).
 *
 * Outputs go to a temp dir, are compared, then deleted per file.
 * Exit 0 = CONTRACT OK, exit 1 = failures printed below.
 */
const path = require("path");
const fs = require("fs");
const os = require("os");
const assert = require("assert");

const PI = "C:/Users/connessn/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent";
const { createJiti } = require(path.join(PI, "node_modules", "jiti"));
const jiti = createJiti(__filename);
const EXT = path.join(__dirname, "index.ts");
const TMP = path.join(os.tmpdir(), "golden-jsonl");

function listFiles(dir, base = dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}
const rm = (p) => fs.rmSync(p, { recursive: true, force: true });

/* ---- independent implementation of the documented contract ---- */

function sanitize(s) {
  return [...String(s)].map((c) => (/[\p{L}\p{N}_\-.]/u.test(c) ? c : "-")).join("");
}

function qualifierOf(record) {
  const type = typeof record.type === "string" && record.type ? record.type : "unknown";
  if (type === "message") {
    const m = record.message;
    return m && typeof m === "object" && !Array.isArray(m) && "role" in m ? String(m.role) : "?";
  }
  return typeof record.customType === "string" && record.customType ? record.customType : "";
}

function label(record) {
  const type = typeof record.type === "string" && record.type ? record.type : "unknown";
  const qual = qualifierOf(record);
  return qual ? `${type}:${qual}` : type;
}

function expectedStem(idx, lineNo, record, width) {
  const type = typeof record.type === "string" && record.type ? record.type : "unknown";
  const qual = qualifierOf(record);
  const parts = [String(idx).padStart(width, "0"), `line${lineNo}`, sanitize(type)];
  if (qual) parts.push(sanitize(qual));
  const raw = record.id;
  const id = typeof raw === "string" && raw ? raw : typeof raw === "number" ? String(raw) : "";
  if (id) parts.push(sanitize(id));
  return parts.join("_");
}

/** Source of truth: every non-empty line that parses to a JSON object. */
function readContract(src) {
  const expected = [];
  const invalid = [];
  const lines = fs.readFileSync(src, "utf8").replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    const lineNo = idx + 1;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      invalid.push(lineNo);
      return;
    }
    if (rec === null || typeof rec !== "object" || Array.isArray(rec)) {
      invalid.push(lineNo);
      return;
    }
    expected.push({ lineNo, record: rec });
  });
  return { expected, invalid };
}

(async () => {
  rm(TMP);
  fs.mkdirSync(TMP, { recursive: true });
  const ns = await jiti.import(EXT);

  const problems = [];
  let bad = 0;

  // (4) command registration smoke test (does NOT touch ctx/ui)
  try {
    const registered = {};
    ns.default({ registerCommand: (name, def) => (registered[name] = def) });
    const cmd = registered["convert_jsonl_conv"];
    if (!cmd || typeof cmd.handler !== "function") {
      bad++;
      problems.push("REGISTER: convert_jsonl_conv missing or has no handler()");
    }
  } catch (e) {
    bad++;
    problems.push(`REGISTER: default export threw: ${e && e.message}`);
  }

  const files = ns.findSessionFiles().sort();
  console.log(`files: ${files.length}`);

  let compares = 0;
  for (let i = 0; i < files.length; i++) {
    const src = files[i];
    const name = path.basename(src);
    // Sessions can be LIVE and growing while we run -> the contract is checked
    // on a frozen snapshot so readContract() and convertSession() see one state.
    const snapDir = path.join(TMP, `snap_${i}`);
    fs.mkdirSync(snapDir, { recursive: true });
    const snapSrc = path.join(snapDir, name);
    fs.copyFileSync(src, snapSrc);
    const { expected, invalid } = readContract(snapSrc);

    if (expected.length === 0) {
      for (const mode of ["readable", "json"]) {
        const dir = path.join(TMP, `${i}_${mode}`);
        const out = ns.convertSession(snapSrc, mode, dir);
        compares++;
        if (out.count !== 0 || !out.summary.includes("no records found")) {
          bad++;
          problems.push(`EMPTY ${mode} ${name}: count=${out.count} summary=${out.summary}`);
        }
        rm(dir);
      }
      rm(snapDir);
      continue;
    }

    const width = Math.max(String(expected.length).length, 3);

    for (const mode of ["readable", "json"]) {
      const dir = path.join(TMP, `${i}_${mode}`);
      const out = ns.convertSession(snapSrc, mode, dir);
      compares++;
      const where = `${mode} ${name}`;

      if (out.count !== expected.length) {
        bad++;
        problems.push(`COUNT ${where}: got ${out.count}, expected ${expected.length}`);
      }
      if (out.warnings.length !== invalid.length) {
        bad++;
        problems.push(`WARNINGS ${where}: got ${out.warnings.length}, expected ${invalid.length} (invalid lines: ${invalid.join(",") || "-"})`);
      }
      if (out.aborted) {
        bad++;
        problems.push(`ABORTED ${where}: unexpected abort`);
      } else if (!out.summary.includes(`${expected.length} records`)) {
        bad++;
        problems.push(`SUMMARY ${where}: ${out.summary.trim()}`);
      }

      const sidecar = mode === "json" ? "_index.txt" : "_conversation.txt";
      let listing;
      try {
        listing = listFiles(dir);
      } catch (e) {
        bad++;
        problems.push(`DIR ${where}: ${e.message}`);
        rm(dir);
        continue;
      }
      const perLine = listing.filter((f) => f !== sidecar);
      if (perLine.length !== expected.length) {
        bad++;
        problems.push(`FILES ${where}: got ${perLine.length} per-line files, expected ${expected.length}`);
      }

      expected.forEach((exp, k) => {
        const stem = expectedStem(k + 1, exp.lineNo, exp.record, width);
        const rel = `${stem}${mode === "json" ? ".json" : ".txt"}`;
        if (!listing.includes(rel)) {
          bad++;
          problems.push(`NAME ${where}: missing ${rel}`);
          return;
        }
        const full = path.join(dir, rel);
        const text = fs.readFileSync(full, "utf8");
        const head = text.split(/\r?\n/)[0] || "";
        if (mode === "json") {
          let got;
          try {
            got = JSON.parse(text);
          } catch (e) {
            bad++;
            problems.push(`PARSE ${where}: ${rel}: ${e.message}`);
            return;
          }
          try {
            assert.deepStrictEqual(got, exp.record);
          } catch (e) {
            bad++;
            problems.push(`ROUNDTRIP ${where}: ${rel}: ${(e.message || "").split("\n")[0]}`);
          }
        } else if (!head.startsWith(`[line ${exp.lineNo}] [${label(exp.record)}]`)) {
          bad++;
          problems.push(`HEAD ${where}: ${rel}: "${head.slice(0, 80)}"`);
        }
      });

      if (mode === "json") {
        const idxPath = path.join(dir, "_index.txt");
        if (!fs.existsSync(idxPath)) {
          bad++;
          problems.push(`INDEX ${where}: _index.txt missing`);
        } else {
          const idxLines = fs.readFileSync(idxPath, "utf8").split(/\r?\n/).filter(Boolean);
          if (idxLines.length !== expected.length) {
            bad++;
            problems.push(`INDEX ${where}: ${idxLines.length} lines, expected ${expected.length}`);
          } else {
            expected.forEach((exp, k) => {
              if (!idxLines[k].endsWith(`(line ${exp.lineNo})`)) {
                bad++;
                problems.push(`INDEX ${where}: row ${k + 1} = "${idxLines[k]}"`);
              }
            });
          }
        }
      } else {
        const convPath = path.join(dir, "_conversation.txt");
        if (!fs.existsSync(convPath)) {
          bad++;
          problems.push(`CONV ${where}: _conversation.txt missing`);
        } else {
          const conv = fs.readFileSync(convPath, "utf8");
          if (!conv.startsWith(`# Conversation: ${name}`)) {
            bad++;
            problems.push(`CONV ${where}: bad header "${conv.split(/\r?\n/)[0]}"`);
          }
          // Every record must appear in the combined file: check the exact
          // provenance head — record content may itself contain head-like text.
          expected.forEach((exp) => {
            const prefix = `[line ${exp.lineNo}] [${label(exp.record)}]`;
            if (!conv.includes(prefix)) {
              bad++;
              problems.push(`CONV ${where}: record at line ${exp.lineNo} missing (${prefix})`);
            }
          });
        }
      }

      rm(dir);
    }
    rm(snapDir);
    if ((i + 1) % 25 === 0) console.log(`  ${i + 1}/${files.length} done (bad so far: ${bad})`);
  }

  rm(TMP);
  console.log(`\ncompares: ${compares} (= ${files.length} files x 2 modes) | problems: ${bad}`);
  for (const p of problems.slice(0, 30)) console.log("PROBLEM:", p);
  console.log(bad === 0 ? "CONTRACT: ALL OK" : "CONTRACT: FAILURES ABOVE");
  process.exit(bad === 0 ? 0 : 1);
})().catch((e) => {
  console.error("THREW:", e);
  process.exit(1);
});