/**
 * screenshot-archive — every tool-produced image is saved to the user's Downloads
 * folder, and the path is appended to the tool result so the model and the user
 * both know where it is.
 *
 * Folder: <Downloads>\pi-screenshots   (e.g. C:\Users\<you>\Downloads\pi-screenshots)
 *   - Downloads is resolved from the Windows known-folder registry entry, so a
 *     redirected/localised folder (OneDrive, "Téléchargements") is honoured.
 *   - Override with PI_SCREENSHOT_DIR=<absolute path> (a subfolder is NOT added then).
 * Retention: files older than 7 days are pruned on each new capture.
 * Cleanup: /screenshots (list) · /screenshots clear (delete all)
 *
 * Safety: only files this extension named (`<tool>-YYYYMMDD-HHMMSS[-n].ext`) are ever
 * pruned or deleted, so a shared folder can never lose unrelated files.
 * Applies to any tool result carrying an image block EXCEPT the built-in `read`
 * (that image is already a file on disk).
 */
import { mkdir, writeFile, readdir, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const KEEP_DAYS = 7;
const KEEP_MS = KEEP_DAYS * 24 * 60 * 60 * 1000;
const SUBDIR = "pi-screenshots";

const EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

/** Only names produced by this extension: <tool>-YYYYMMDD-HHMMSS[-n].<ext> */
const OWN_FILE = /-(19|20)\d{6}-\d{6}(-\d+)?\.(png|jpe?g|webp|gif)$/i;

function downloadsDir(): string {
  // 1. `{374DE290-123F-4565-9164-39C4925E467B}` = FOLDERID_Downloads
  try {
    const r = spawnSync(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders", "/v", "{374DE290-123F-4565-9164-39C4925E467B}"],
      { encoding: "utf8", timeout: 2000, windowsHide: true },
    );
    const m = /REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(r.stdout ?? "");
    if (m) {
      const p = m[1].replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? `%${v}%`);
      if (!p.includes("%") && existsSync(p)) return p;
    }
  } catch {
    /* registry unavailable — fall through */
  }
  // 2. conventional locations (localised name included), 3. temp
  for (const c of [join(homedir(), "Downloads"), join(homedir(), "Téléchargements")]) {
    if (existsSync(c)) return c;
  }
  return join(tmpdir(), SUBDIR);
}

const OVERRIDE = (process.env.PI_SCREENSHOT_DIR ?? "").trim();
const DIR = OVERRIDE
  ? OVERRIDE.replace(/^~/, homedir())
  : join(downloadsDir(), SUBDIR);

function stamp(d = new Date()): string {
  const p = (n: number, l = 2) => String(n).padStart(l, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

type Entry = { name: string; size: number; mtime: number };

async function list(): Promise<Entry[]> {
  try {
    const names = await readdir(DIR);
    const out: Entry[] = [];
    for (const name of names) {
      if (!OWN_FILE.test(name)) continue; // never touch foreign files
      const st = await stat(join(DIR, name)).catch(() => null);
      if (st?.isFile()) out.push({ name, size: st.size, mtime: st.mtimeMs });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  } catch {
    return [];
  }
}

async function prune(): Promise<void> {
  const cutoff = Date.now() - KEEP_MS;
  for (const e of await list()) {
    if (e.mtime < cutoff) await unlink(join(DIR, e.name)).catch(() => {});
  }
}

const human = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1048576).toFixed(1)} MB`);

/** ctx.ui.notify throws outside the interactive TUI (print/RPC modes). */
function say(ctx: any, text: string): void {
  try {
    ctx.ui.notify(text, "info");
  } catch {
    /* non-interactive mode: nothing to show */
  }
}

export default function (pi: ExtensionAPI) {
  // ── persist every tool-produced screenshot ──────────────────────────────
  pi.on("tool_result", async (event: any) => {
    try {
      if (event?.toolName === "read") return; // source image already exists on disk
      const blocks: any[] = Array.isArray(event?.content) ? event.content : [];
      const images = blocks.filter((b) => b?.type === "image" && typeof b.data === "string");
      if (images.length === 0) return;

      await mkdir(DIR, { recursive: true });
      const safeTool = String(event.toolName ?? "tool").replace(/[^A-Za-z0-9_.-]+/g, "_");
      const base = stamp();
      const notes: string[] = [];

      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        const ext = EXT[String(img.mimeType ?? "").toLowerCase()] ?? ".png";
        const name = `${safeTool}-${base}${images.length > 1 ? `-${i + 1}` : ""}${ext}`;
        const file = join(DIR, name);
        const buf = Buffer.from(img.data, "base64");
        await writeFile(file, buf);
        notes.push(`[screenshot saved: ${file} · ${human(buf.length)}]`);
      }

      await prune();
      return { content: [...blocks, ...notes.map((text) => ({ type: "text", text }))] };
    } catch {
      return; // never break a tool result because archiving failed
    }
  });

  // ── /screenshots — inspect or clear the folder ──────────────────────────
  pi.registerCommand("screenshots", {
    description: `List or clear archived screenshots (${DIR})`,
    getArgumentCompletions: (prefix: string) =>
      ["clear", "path"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v })),
    handler: async (args: string, ctx: any) => {
      const arg = (args ?? "").trim();
      if (arg === "path") {
        say(ctx, DIR);
        return;
      }
      const files = await list();
      if (arg === "clear") {
        let freed = 0;
        for (const e of files) {
          await unlink(join(DIR, e.name)).catch(() => {});
          freed += e.size;
        }
        say(ctx, `Deleted ${files.length} file(s), freed ${human(freed)} from ${DIR}`);
        return;
      }
      const total = files.reduce((s, e) => s + e.size, 0);
      const head = `${DIR}\n${files.length} file(s), ${human(total)} (auto-pruned after ${KEEP_DAYS} days)\n`;
      const body = files
        .slice(0, 12)
        .map((e) => `  ${new Date(e.mtime).toISOString().slice(0, 19).replace("T", " ")}  ${human(e.size).padStart(8)}  ${e.name}`)
        .join("\n");
      say(ctx, head + (body || "  (empty)") + (files.length > 12 ? `\n  … ${files.length - 12} more` : ""));
    },
  });
}
