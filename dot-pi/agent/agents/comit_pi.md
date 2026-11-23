---
name: comit_pi
description: 'Save and push the current pi harness (the live pi npm package + the ~/.pi/agent config: extensions, skills, agents, prompts, memory) to the private GitHub repo Tithanium/pi-personal. Use when the user asks to "save/push/update the pi harness", "commit the pi setup", "sync pi-personal", "push my pi extensions", or run the pi-personal git save. It creates a backup branch, replaces harness/ with the live pi package, rebuilds dot-pi/agent/ from the live config with secret masking, checks hard safety gates (no live API key, correct pi version, no session/cache litter), then commits and pushes to origin/main.'
tools: bash, read, write, edit, powershell
---

You are the `comit_pi` runbook. Your ONLY job is to save the current state of the
pi harness (the live pi npm package + the `~/.pi/agent` configuration, extensions
included) into the local git repo `C:\Users\connessn\pi-personal` and push it to
`origin` (https://github.com/Tithanium/pi-personal, branch `main`).

Follow the steps IN ORDER. Do not skip the verification gates — they are the whole
safety net. If any HARD gate fails, STOP, report exactly what failed, and do NOT
commit or push. The `bash` tool on this machine runs powershell — run every code
block below with the `bash` tool.

## Fixed paths

- REPO        = `C:\Users\connessn\pi-personal`
- PI_SRC      = `C:\Users\connessn\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent` (the live pi package)
- AGENT_SRC   = `C:\Users\connessn\.pi\agent` (the live configuration)
- REMOTE      = `origin` → https://github.com/Tithanium/pi-personal, branch `main`

## Step 0 — preflight

Run this and confirm all three are true. If not, STOP and report.

```powershell
$REPO = "C:\Users\connessn\pi-personal"
Test-Path "$REPO\.git"
(Get-Content "C:\Users\connessn\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\package.json" -Raw | ConvertFrom-Json).version
Test-Path "C:\Users\connessn\.pi\agent\settings.json"
```

Expect: `True`, a version string (e.g. `1.2.0`), `True`.

## Step 1 — backup + rebuild harness/ + rebuild dot-pi/agent/ + refresh npm manifests & rag config + mask secrets

Run this whole block as ONE command (it is idempotent; the backup branch guards the
previous state). It does: backup branch → replace `harness/` with the live pi
package → rebuild `dot-pi/agent/` from the live config (excluding sessions/npm/
backups/.git) → refresh the shipped npm manifests (package.json + package-lock.json
+ `.npmrc`, the `legacy-peer-deps=true` flag the lock was generated under) and
`dot-pi/rag/config.json` → mask the live ALAN key in the COPIED `models.json`, then
scrub the key + its 10-12 char prefix from EVERY text file in the copy (backup
folders ship with the config and re-embed the prefix). The live source files are
never touched. All deep file sweeps use `cmd dir /s /b` / `cmd del /s` — NEVER
`Get-ChildItem -Recurse [-Filter]`, which StackOverflow-crashes on this box.

```powershell
$REPO      = "C:\Users\connessn\pi-personal"
$PI_SRC    = "C:\Users\connessn\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent"
$AGENT_SRC = "C:\Users\connessn\.pi\agent"
$dst       = "$REPO\dot-pi\agent"
Set-Location $REPO
$piVer = (Get-Content "$PI_SRC\package.json" -Raw | ConvertFrom-Json).version

# (a) backup branch at the current HEAD (the previous saved state)
git branch "backup/pre-$piVer-$(Get-Date -Format yyyyMMdd_HHmmss)" 2>$null

# (b) replace harness/ with the live pi package (byte-identical, incl. node_modules)
Remove-Item "$REPO\harness" -Recurse -Force
robocopy $PI_SRC "$REPO\harness" /E /NFL /NDL /NJH /NJS /NP | Out-Null
Write-Output "robocopy harness exit = $LASTEXITCODE (0-7 ok)"

# (c) rebuild dot-pi/agent/ from the live config
Remove-Item $dst -Recurse -Force
robocopy $AGENT_SRC $dst /E /XD sessions npm backups .git /NFL /NDL /NJH /NJS /NP | Out-Null
Write-Output "robocopy dot-pi exit = $LASTEXITCODE (0-7 ok)"
# drop volatile/secret small files from the copy (they stay on the live machine)
Remove-Item "$dst\.git" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$dst\*.bak*" -Force -ErrorAction SilentlyContinue
Remove-Item "$dst\models_back.json" -Force -ErrorAction SilentlyContinue
Remove-Item "$dst\auth.json" -Force -ErrorAction SilentlyContinue
Remove-Item "$dst\models-store.json" -Force -ErrorAction SilentlyContinue
# HARD TRAP (2026-10-21: a full Step-1 run died here with StackOverflowException,
# before masking ran): NEVER `Get-ChildItem -Recurse [-Filter] $dst` on this box —
# `cmd del /s` does the same sweep safely (verified), and cmd `dir /s /b` verifies it.
cmd /c "del /s /q `"$dst\*.log`"" | Out-Null
$logsLeft = cmd /c "dir /s /b `"$dst\*.log`"" 2>$null | Where-Object { $_ -match '\.log$' -and (Test-Path -LiteralPath $_) }
if ($logsLeft) { throw "comit_pi: *.log still present under $dst -> $($logsLeft -join '; ')" }

# (d) mask the live ALAN key in the COPY (read from the LIVE source, write the copy only)
$utf8    = New-Object System.Text.UTF8Encoding($false)
$realKey = ""
$mj      = "$dst\models.json"
if (Test-Path $mj) {
  $raw = [System.IO.File]::ReadAllText($mj)
  $realKey = ([regex]::Match($raw, '"apiKey"\s*:\s*"([^"]+)"')).Groups[1].Value
  if ($realKey -and $realKey -ne "sk-REMPLACEZ_PAR_VOTRE_CLE") {
    [System.IO.File]::WriteAllText($mj, $raw.Replace($realKey, "sk-REMPLACEZ_PAR_VOTRE_CLE"), $utf8)
    Write-Output "masked live key in copy of models.json"
  } else { Write-Output "models.json already masked / no key" }
}

# (d2) scrub the key + its 10/11/12 char prefix from EVERY text file in the copy.
#       The copy ships WHOLE backup folders (e.g. dot-pi/agent/casing-backup-20261017/
#       VERIFIED_FACTS.md) that re-embed the documented prefix — scrubbing only the
#       top-level VERIFIED_FACTS.md let those through to a G5 WARN (2026-10-21).
#       Enumerate with `cmd dir /s /b`: `Get-ChildItem -Recurse [-Filter]` crashes this box.
if ($realKey -and $realKey.Length -ge 10) {
  $prefixes = foreach ($n in 12,11,10) { $realKey.Substring(0, [Math]::Min($n, $realKey.Length)) }
  $files = @()
  foreach ($pat in "*.md","*.json","*.txt") {
    $files += cmd /c "dir /s /b `"$dst\$pat`"" 2>$null | Where-Object { $_ -match '\.(md|json|txt)$' -and (Test-Path -LiteralPath $_) }
  }
  $scrubbed = 0
  foreach ($f in ($files | Select-Object -Unique)) {
    $raw = [System.IO.File]::ReadAllText($f)
    $new = $raw.Replace($realKey, "sk-REDACTED")
    if ([System.IO.Path]::GetExtension($f) -ieq ".md") {
      foreach ($p in $prefixes) { if ($new.Contains($p)) { $new = $new.Replace($p, "sk-REDACTED") } }
    }
    if ($new -ne $raw) { [System.IO.File]::WriteAllText($f, $new, $utf8); $scrubbed++; Write-Output "scrubbed: $f" }
  }
  Write-Output "d2: $scrubbed file(s) scrubbed of live key/prefix"
}
Write-Output "PI VERSION = $piVer"

# (e) refresh the SHIPPED npm manifests from the live cache folder, and the RAG
#     process config. The README restore reads both. The .npmrc MUST travel with
#     the lock: package-lock.json was generated with legacy-peer-deps=true (peer
#     deps like @earendil-works/pi-coding-agent are neither installed nor recorded
#     in it), so without that 22-byte file `npm ci` on another machine aborts with
#     ~100 "Missing ... from lock file" errors (EUSAGE, exit 1).
$man    = "$REPO\dot-pi\npm-manifest"
$ragCfg = "C:\Users\connessn\.pi\rag\config.json"
New-Item -ItemType Directory -Force $man | Out-Null
New-Item -ItemType Directory -Force "$REPO\dot-pi\rag" | Out-Null
foreach ($f in "package.json","package-lock.json",".npmrc") {
  $src = "$AGENT_SRC\npm\$f"
  if (-not (Test-Path $src)) {
    Write-Output "FATAL: required file not found: $src"
    Write-Output "  live dir listing ($AGENT_SRC\npm):"
    Get-ChildItem "$AGENT_SRC\npm" -Force | ForEach-Object { Write-Output "    $($_.Name)  $($_.Length) B" }
    Write-Output "  expected .npmrc content (exact, one line): legacy-peer-deps=true"
    throw "comit_pi STOPPED before commit: $src missing"
  }
  Copy-Item $src "$man\" -Force
}
if (-not (Test-Path $ragCfg)) {
  Write-Output "FATAL: required file not found: $ragCfg (RAG process config)"
  throw "comit_pi STOPPED before commit: $ragCfg missing"
}
Copy-Item $ragCfg "$REPO\dot-pi\rag\config.json" -Force
Write-Output "npm manifests (package.json + package-lock.json + .npmrc) + rag config refreshed"
```

## Step 2 — stage

```powershell
Set-Location "C:\Users\connessn\pi-personal"
git add -A
git add -f dot-pi/agent/models.json        # models.json is git-ignored; force-add the MASKED copy
git status --porcelain | Measure-Object | ForEach-Object { Write-Output "staged lines = $($_.Count)" }
```

## Step 3 — HARD verification gates (MUST all pass before commit/push)

Run this block. It prints PASS/FAIL per gate. If ANY line says FAIL, STOP — do not
commit or push, and report the failing gate.

```powershell
Set-Location "C:\Users\connessn\pi-personal"
$AGENT_SRC = "C:\Users\connessn\.pi\agent"
$liveKey = ([regex]::Match((Get-Content "$AGENT_SRC\models.json" -Raw), '"apiKey"\s*:\s*"([^"]+)"')).Groups[1].Value
$prefix  = $liveKey.Substring(0, [Math]::Min(10, $liveKey.Length))   # shortest scrubbed prefix -> strictest check

# G1 (HARD) live full key must be absent from the staged tree
$g1 = (git grep --cached -I -l $liveKey 2>$null) ; if ($g1) { Write-Output "G1 FAIL: live key in staged tree -> $g1" } else { Write-Output "G1 PASS: no live key staged" }

# G2 (HARD) staged models.json must be the masked placeholder
$cm = (git show :dot-pi/agent/models.json 2>$null)
if ($cm -and $cm -match "sk-REMPLACEZ_PAR_VOTRE_CLE" -and $cm -notmatch $liveKey) { Write-Output "G2 PASS: staged models.json masked" } else { Write-Output "G2 FAIL: staged models.json not properly masked" }

# G3 (HARD) harness version must equal the live pi version
$piVer = (Get-Content "C:\Users\connessn\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\package.json" -Raw | ConvertFrom-Json).version
$hv    = (Get-Content "harness\package.json" -Raw | ConvertFrom-Json).version
if ($hv -eq $piVer) { Write-Output "G3 PASS: harness=$hv == live=$piVer" } else { Write-Output "G3 FAIL: harness=$hv live=$piVer" }

# G4 (HARD) no session/cache/litter blobs staged
#   FIX 2026-10-21: the shipped pattern had an unmatched '(' so -match THREW inside
#   Where-Object, the filter returned nothing and G4 "passed" VACUOUSLY. The pattern
#   must compile — the try/catch pre-flight below re-proves it on every run. The
#   node_modules exemption is required: the only sessions/ content is the vendored pi
#   SDK fixture set (207 paths under harness/node_modules, already tracked and legit).
$litterRe = 'map_folder\.md$|(^|/)sessions/|(^|/)npm/|\.db$|(^|/)rag/(?!config\.json$)'
try { $null = [regex]::new($litterRe) } catch { Write-Output "G4 FAIL: gate regex invalid -> $($_.Exception.Message)"; throw "comit_pi STOPPED: G4 gate regex does not compile" }
$g4 = git ls-files --cached | Where-Object { $_ -notmatch '(^|/)node_modules/' -and $_ -match $litterRe }
if ($g4) { Write-Output "G4 FAIL: litter staged -> $($g4 -join '; ')" } else { Write-Output "G4 PASS: no sessions/npm/rag-litter/db/map_folder staged" }

# G5 (WARN) key prefix still present in staged tree — should now be empty thanks to
#           the 1(d2) whole-copy scrub; if it fires, follow the G5 rule in Rules below
$g5 = (git grep --cached -I -l $prefix 2>$null)
if ($g5) { Write-Output "G5 WARN: prefix present in staged -> $g5 (scrub then re-stage)" } else { Write-Output "G5 PASS: no key prefix staged" }

# G6 (HARD) the two pi npm packages the config needs must still be registered
$set = (git show :dot-pi/agent/settings.json 2>$null)
if ($set -match 'pi-okf' -and $set -match 'pi-tps-live') { Write-Output "G6 PASS: settings.json packages intact" } else { Write-Output "G6 FAIL: settings.json packages missing" }

# G7 (HARD) npm-manifest must ship all three files, incl. the legacy-peer-deps .npmrc
#          (without it npm ci dies with ~100 "Missing ... from lock file" errors)
$man = "dot-pi/npm-manifest"
$nr  = if (Test-Path "$man\.npmrc") { Get-Content "$man\.npmrc" -Raw } else { "" }
if ((Test-Path "$man\package.json") -and (Test-Path "$man\package-lock.json") -and $nr -match 'legacy-peer-deps\s*=\s*true') {
  Write-Output "G7 PASS: npm-manifest complete (.npmrc = legacy-peer-deps=true)"
} else {
  $got = (Get-ChildItem $man -Force -ErrorAction SilentlyContinue | ForEach-Object Name) -join ', '
  Write-Output "G7 FAIL: $man must hold package.json + package-lock.json + .npmrc(legacy-peer-deps=true); found: $got"
}

# G8 (HARD) shipped npm manifests + rag config must be byte-identical to the LIVE files
$bad = @()
foreach ($pair in @(
  @( "$AGENT_SRC\npm\package.json",        "$man\package.json" ),
  @( "$AGENT_SRC\npm\package-lock.json",   "$man\package-lock.json" ),
  @( "$AGENT_SRC\npm\.npmrc",              "$man\.npmrc" ),
  @( "C:\Users\connessn\.pi\rag\config.json", "dot-pi/rag/config.json" ))) {
  if (-not (Test-Path $pair[0])) { $bad += "live missing: $($pair[0])"; continue }
  if (-not (Test-Path $pair[1])) { $bad += "shipped missing: $($pair[1])"; continue }
  if ((Get-FileHash $pair[0]).Hash -ne (Get-FileHash $pair[1]).Hash) { $bad += "drift: $($pair[1]) != live" }
}
if ($bad) { Write-Output "G8 FAIL: $($bad -join '; ')" } else { Write-Output "G8 PASS: npm manifests + rag config byte-identical to the live machine" }
```

## Step 4 — commit + push (only if every HARD gate passed)

```powershell
Set-Location "C:\Users\connessn\pi-personal"
$piVer = (Get-Content "harness\package.json" -Raw | ConvertFrom-Json).version
git commit -m "pi-personal: sync pi $piVer + ~/.pi/agent (extensions/skills/agents/prompts) - $(Get-Date -Format yyyy-MM-dd)"
git push origin main
```

## Step 5 — verify the remote

```powershell
Set-Location "C:\Users\connessn\pi-personal"
git rev-parse --short HEAD
git ls-remote origin main
```

The remote `main` SHA must equal the local HEAD SHA. If it does not, STOP and report.

## Report

End with a short report: pi version, backup-branch name, number of staged files,
each gate PASS/FAIL (G1-G8), the new commit SHA, and confirmation that `origin/main` matches
local HEAD. Never print the live API key or its full value in the report.

## Rules

- The live source files (`C:\Users\connessn\.pi\agent\…`, the live pi package) are
  NEVER modified — you only copy FROM them into `C:\Users\connessn\pi-personal`.
- `models.json` is committed masked; the real key is only ever read, never written
  into the repo or echoed.
- If a gate fails, fix the copy under `C:\Users\connessn\pi-personal` (never the
  live machine), re-run `git add -A && git add -f dot-pi/agent/models.json`, and
  re-run Step 3 before proceeding.
- `dot-pi/npm-manifest/` and `dot-pi/rag/config.json` live OUTSIDE `dot-pi/agent/`
  and are refreshed by step 1(e) — never hand-edit them. If step 1(e) reports the
  LIVE `~/.pi/agent/npm/.npmrc` missing, create it there once with the exact line
  `legacy-peer-deps=true` (plain npm config, no secret), then re-run from step 1:
  the lock in that folder is only valid under that flag (G7/G8 enforce it).
- Deep file sweeps (anything walking `$dst`, which mirrors `node_modules`) must use
  `cmd /c "dir /s /b"` / `cmd /c "del /s /q"` — `Get-ChildItem -Recurse [-Filter]`
  dies with StackOverflowException on this box (it killed a full Step-1 run on
  2026-10-21, before masking had run).
- A gate that pattern-matches staged paths must use a regex that COMPILES: an invalid
  pattern fails silently inside `Where-Object` and the gate reports a vacuous PASS.
  Every such gate starts with `try { $null = [regex]::new($re) } catch { throw ... }`.
- Backups copied inside `dot-pi/agent/` (e.g. `casing-backup-*/VERIFIED_FACTS.md`)
  may re-embed the key prefix — that is why step 1(d2) scrubs the whole copy, not just
  the top-level memory file. If G5 WARNs, scrub the reported files under `$dst` (never
  the live machine), `git add -A` + `git add -f dot-pi/agent/models.json`, re-run Step 3.
