/**
 * build.ts — in-place indexing with single-transaction atomicity.
 *
 * A build updates the LIVE `rag.db` directly: it computes the delta (files to
 * re-index + paths to prune), then hands the whole delta to indexFiles(),
 * which applies it inside ONE SQLite transaction:
 *
 *   1. sweep legacy build-aside leftovers (`rag.db.build-*`, `rag.db.old-*`)
 *      from the store directory — pure litter removal, never touches rag.db,
 *   2. open the live database,
 *   3. compute the prune set — `deletePaths`, plus every indexed file that is
 *      NOT in the build's path list when `force` reproduces the old
 *      from-scratch (copyExisting:false) semantics,
 *   4. run the normal indexFiles() pipeline: chunking and embedding happen
 *      outside the transaction; prune + delete-old-row + insert-new-row commit
 *      together as a single atomic transaction at the end.
 *
 * Crash/exception safety: if the process dies or the build throws before the
 * transaction commits, SQLite rolls it back — the previous index stays intact
 * byte-for-byte. There is no secondary file, no rename, no swap.
 *
 * (The build-aside era this replaces wrote `rag.db.build-<ts>-<rand>` and
 * renamed it over the live reference; its cleanup/export surface —
 * SECONDARY_PREFIX, freshSecondaryPath, removeSecondary,
 * cleanupOrphanedSecondaries — is kept so stores that still carry orphaned
 * leftovers get swept, and because legacy callers/tests import those names.)
 */
import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { dbFile, getRagDir } from "./store.ts";
import { openDb } from "./db.ts";
import { indexFiles } from "./indexing.ts";
import { normalizePath } from "./chunking.ts";
import type { ProgressCallbacks } from "./indexing.ts";

export interface BuildOptions {
  /** Files to (re)index in the live database. */
  paths: string[];
  /** Force re-embed even when the content hash matches (full rebuild). Also
   *  prunes every indexed file not in `paths` (from-scratch semantics). */
  force?: boolean;
  /**
   * @deprecated Legacy build-aside field — IGNORED. Builds now update the
   * live database in place; there is no separate file to carry rows over
   * from. Accepted so older callers/tests keep passing it.
   */
  copyExisting?: boolean;
  /** File paths to drop from the live database (deleted/pruned files). */
  deletePaths?: string[];
  /** Progress callbacks, forwarded to indexFiles(). */
  progress?: ProgressCallbacks;
}

export interface BuildResult {
  indexed: number;
  chunks: number;
  skipped: number;
  durationMs: number;
  /** Legacy build-aside field — always 0 (nothing is copied anywhere). */
  copied: number;
  /** Chunk rows removed via the prune set (deletePaths / force complement). */
  pruned: number;
  /** The live database path the build wrote to. */
  builtAt: string;
}

/** Prefix of in-flight secondary database files (legacy build-aside era). */
export const SECONDARY_PREFIX = "rag.db.build-";

/** Pick a secondary database path that does not exist yet. */
export function freshSecondaryPath(ragDir: string): string {
  for (let i = 0; i < 8; i++) {
    const p = join(ragDir, `${SECONDARY_PREFIX}${Date.now()}-${randomBytes(4).toString("hex")}`);
    if (!existsSync(p)) return p;
  }
  return join(ragDir, `${SECONDARY_PREFIX}${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1_000_000)}`);
}

/** Remove the WAL/SHM sidecars of a database file (best effort). */
function removeSidecars(mainPath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    try {
      const p = mainPath + suffix;
      if (existsSync(p)) unlinkSync(p);
    } catch { /* best effort */ }
  }
}

/** Remove a secondary database file plus any sidecars it left behind. */
export function removeSecondary(path: string): void {
  removeSidecars(path);
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch { /* best effort */ }
}

/**
 * Remove orphaned secondary databases and old-reference asides in `ragDir` —
 * leftovers of the build-aside era (or of a legacy build whose process died
 * before its final swap). In-place builds never create such files; these are
 * pure litter and are never the live reference file itself. Returns the count.
 */
export function cleanupOrphanedSecondaries(ragDir: string): number {
  let entries: string[] = [];
  try {
    entries = readdirSync(ragDir);
  } catch {
    return 0; // store dir does not exist yet
  }
  let removed = 0;
  for (const e of entries) {
    const isSecondary = e.startsWith(SECONDARY_PREFIX);
    const isOldAside = /^rag\.db\.old-/.test(e);
    if (isSecondary || isOldAside) {
      removeSecondary(join(ragDir, e));
      removed++;
    }
  }
  return removed;
}

// ── Build lock — serializes ALL builds (explicit commands + background) ─────

let chain: Promise<unknown> = Promise.resolve();
let active = false;
let kind: string | undefined;

/** True while any index build (background or explicit) is running. */
export function isBuildActive(): boolean {
  return active;
}

/** Label of the build currently running ("index", "rebuild", "refresh", "background refresh"). */
export function buildKind(): string | undefined {
  return kind;
}

/**
 * Run `fn` with all other builds serialized behind it. The lock is released
 * when `fn` settles (success or failure) and the queued build starts next.
 */
export async function withBuildLock<T>(newKind: string, fn: () => Promise<T>): Promise<T> {
  const prev = chain;
  let release!: () => void;
  chain = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  active = true;
  kind = newKind;
  try {
    return await fn();
  } finally {
    active = false;
    kind = undefined;
    release();
  }
}

/**
 * Update the live index in place: prune the requested delta and (re)index the
 * requested paths in ONE transaction on the live database (see the module
 * header). Callers serialize themselves behind withBuildLock() as before.
 * Throws on any failure — the transaction is rolled back and the previous
 * index is untouched. Returns the legacy result shape: `copied` is kept for
 * compatibility and is always 0; `builtAt` is the live database path.
 */
export async function buildAndSwapIndex(opts: BuildOptions): Promise<BuildResult> {
  const ragDir = getRagDir();
  const livePath = dbFile(ragDir);
  const startedAt = Date.now();

  // Sweep legacy build-aside leftovers (rag.db.build-* / rag.db.old-*) —
  // litter only, never the live database.
  cleanupOrphanedSecondaries(ragDir);

  // Stable path identity (forward slashes) so prune + index matches the
  // stored form regardless of how callers spelled the paths.
  const paths = opts.paths.map(normalizePath);

  const db = openDb(ragDir);
  try {
    // Prune set: explicit deletePaths, plus — when force reproduces the old
    // copyExisting:false from-scratch build — every indexed file NOT in the
    // requested path list, so stale rows disappear when the transaction lands.
    const deletePaths = (opts.deletePaths ?? []).map(normalizePath);
    if (opts.force) {
      const rows = db.prepare("SELECT path FROM files").all() as { path: string }[];
      const keep = new Set(paths);
      for (const row of rows) {
        if (!keep.has(row.path)) deletePaths.push(row.path);
      }
    }

    // ONE transaction (inside indexFiles): prune + delete-old-row + inserts.
    const result = await indexFiles(paths, opts.progress, db, opts.force, deletePaths);

    return {
      indexed: result.indexed,
      chunks: result.chunks,
      skipped: result.skipped,
      durationMs: Date.now() - startedAt,
      copied: 0,
      pruned: result.pruned,
      builtAt: livePath,
    };
  } finally {
    db.close();
  }
}