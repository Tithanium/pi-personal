// READ-ONLY measurement: largest extension-allowed text files across the 4
// tracked roots of the LIVE rag config (never writes anywhere).
import fs from "node:fs";
import path from "node:path";

const CFG = "C:/Users/connessn/.pi/rag/config.json";
const cfg = JSON.parse(fs.readFileSync(CFG, "utf-8").replace(/^\uFEFF/, ""));

// constants.ts DEFAULT_TEXT_EXTS (kept literal so this runs without jiti).
const DEFAULT_TEXT_EXTS = new Set([
  ".md", ".mdx", ".txt", ".rst",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".rs", ".go", ".java", ".kt", ".kts", ".scala",
  ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".hxx",
  ".cs", ".fs", ".vb",
  ".swift", ".m", ".mm",
  ".rb", ".php", ".pl", ".lua", ".dart", ".ex", ".exs", ".erl", ".clj", ".cljs", ".edn",
  ".vue", ".svelte", ".astro",
  ".css", ".scss", ".sass", ".less",
  ".html", ".htm",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".xml", ".tsv",
  ".sh", ".bash", ".zsh", ".fish", ".ps1",
  ".sql", ".graphql", ".gql", ".proto",
  ".env", ".gitignore", ".dockerfile", ".tf", ".hcl",
  ".dat",
]);
for (const e of cfg.extraExtensions ?? []) {
  const n = e.trim().toLowerCase();
  if (n) DEFAULT_TEXT_EXTS.add(n.startsWith(".") ? n : "." + n);
}
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "__pycache__", ".venv", "venv", ".cache"]);
// excludePatterns in config = ["okf/*"] -> skip okf dirs (approximation of the walk)
const EXCLUDE_DIRS = new Set(["okf"]);

const hits = [];
let scanned = 0;
function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const fp = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".") || EXCLUDE_DIRS.has(ent.name)) continue;
      walk(fp);
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase();
      if (!DEFAULT_TEXT_EXTS.has(ext)) continue;
      let st; try { st = fs.statSync(fp); } catch { continue; }
      hits.push({ path: fp.replace(/\\/g, "/"), size: st.size, ext });
      scanned++;
    }
  }
}

const t0 = Date.now();
for (const root of cfg.trackedPaths) {
  if (!fs.existsSync(root)) { console.log(`MISSING ROOT: ${root}`); continue; }
  const st = fs.statSync(root);
  if (st.isFile()) {
    const ext = path.extname(root).toLowerCase();
    if (DEFAULT_TEXT_EXTS.has(ext)) hits.push({ path: root.replace(/\\/g, "/"), size: st.size, ext });
    continue;
  }
  walk(root);
}
hits.sort((a, b) => b.size - a.size);
console.log(`roots=${cfg.trackedPaths.length} allowed-text-ext files scanned=${scanned} in ${Date.now() - t0} ms`);
console.log("TOP 10 by size:");
hits.slice(0, 10).forEach((h, i) => console.log(`${String(i + 1).padStart(2)}. ${String(h.size).padStart(12)} ${h.ext.padEnd(6)} ${h.path}`));

// NUL-sniff first 8 KB of the top 10 (read-only probe)
console.log("\nNUL probe (first 8192 bytes) of the top 10:");
for (const h of hits.slice(0, 10)) {
  let verdict = "read-error";
  try {
    const fd = fs.openSync(h.path, "r");
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, 8192, 0);
    fs.closeSync(fd);
    const idx = buf.subarray(0, n).indexOf(0);
    verdict = idx === -1 ? "clean (no NUL)" : `NUL at offset ${idx}`;
  } catch (e) { verdict = `read-error: ${e.message}`; }
  console.log(`  ${String(h.size).padStart(12)} ${h.ext.padEnd(6)} ${verdict.padEnd(20)} ${h.path}`);
}
// also probe the known offender for reference
const bad = "C:/Users/connessn/Datas/02_RECHERCHE/00_Biblio/Doc_tech_ANSYS/Exemples_ANSYS/td-27/Hot_Rolling_Model.rst";
try {
  const st = fs.statSync(bad);
  const fd = fs.openSync(bad, "r");
  const buf = Buffer.alloc(8192);
  const n = fs.readSync(fd, buf, 0, 8192, 0);
  fs.closeSync(fd);
  const idx = buf.subarray(0, n).indexOf(0);
  console.log(`\nOFFENDER (bug case): size=${st.size} NUL ${idx === -1 ? "none in first 8K" : "at offset " + idx} — ext .rst allowed=${DEFAULT_TEXT_EXTS.has(".rst")}`);
} catch (e) { console.log(`OFFENDER probe failed: ${e.message}`); }