// ANSI color escapes — used by stderr progress lines and TUI widgets in
// callers that don't have access to ctx.ui.theme.
export const RST = "\x1b[0m", B = "\x1b[1m", D = "\x1b[2m";
export const GREEN = "\x1b[32m", YELLOW = "\x1b[33m", CYAN = "\x1b[36m", RED = "\x1b[31m", MAGENTA = "\x1b[35m";

export const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
export const VECTOR_DIM = 384;

export const DEFAULT_TEXT_EXTS = [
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
];

export const BINARY_DOC_EXTS = new Set([".docx"]);

/** Size cap for .dat files only (binary-ish data files). */
export const DAT_MAX_BYTES = 1_000_000;
// ── Phase A binary-file guard (allowed-TEXT-ext branch of acceptable) ──────
// Why: the 271,581,184-byte ANSYS result file `.../Exemples_ANSYS/td-27/
// Hot_Rolling_Model.rst` collides with the reStructuredText `.rst` extension,
// slipped through the allowed-text-ext check, was decoded as UTF-8 and
// produced 10,568 garbage chunks (~402 MB = 29% of the DB). 50 MB sits ~12x
// above the largest legitimate non-.dat text file measured across all 4
// tracked roots (Ansys_Mechanical_APDL_Command_Reference.txt = 4,185,584 B)
// and excludes the offender by ~5.4x — no real file is lost to the cap.
export const TEXT_MAX_BYTES = 50_000_000;
/** Header slice sniffed for NUL bytes (binary fingerprint): one small sync read per file. */
export const TEXT_NUL_SNIFF_BYTES = 8192;
export const BINARY_DOC_MAX_BYTES = 100_000_000;

export const SKIP_DIRS = new Set([
  "node_modules", ".git", ".next", "dist", "build", "__pycache__", ".venv", "venv", ".cache",
]);
