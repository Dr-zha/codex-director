import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedCodexBinary } from "./protocol-types.js";

const INSTALL_HINT =
  process.platform === "win32"
    ? 'Install Codex CLI via `npm install -g @openai/codex` or PowerShell `irm https://chatgpt.com/codex/install.ps1 | iex`, or set `CODEX_DIRECTOR_BINARY`.'
    : 'Install Codex CLI via `npm install -g @openai/codex` (or `brew install --cask codex`), or set `CODEX_DIRECTOR_BINARY`.';

interface CandidateBinary {
  path: string;
  source: ResolvedCodexBinary["source"];
}

function findInPath(): string | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("where.exe", ["codex"], {
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const lines = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && existsSync(l));
      // Prefer .exe over .cmd/.ps1 wrappers when available
      const exe = lines.find((l) => l.toLowerCase().endsWith(".exe"));
      return exe ?? lines[0] ?? null;
    }
    const out = execFileSync("which", ["codex"], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out && existsSync(out) ? out : null;
  } catch {
    return null;
  }
}

function findWindowsAppxBinary(): string | null {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        '(Get-AppxPackage -Name "OpenAI.Codex" -ErrorAction SilentlyContinue | Select-Object -First 1).InstallLocation',
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }
    ).trim();
    if (!out) return null;
    const candidate = path.join(out, "app", "resources", "codex.exe");
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function findDesktopAndIdeCandidates(): CandidateBinary[] {
  const candidates: CandidateBinary[] = [];
  const home = os.homedir();

  if (process.platform === "darwin") {
    for (const appPath of [
      "/Applications/Codex.app/Contents/Resources/codex",
      path.join(home, "Applications", "Codex.app", "Contents", "Resources", "codex"),
    ]) {
      if (existsSync(appPath)) {
        candidates.push({ path: appPath, source: "desktop" });
      }
    }
  } else if (process.platform === "linux") {
    for (const binPath of [
      path.join(home, ".local", "bin", "codex"),
      "/usr/local/bin/codex",
    ]) {
      if (existsSync(binPath)) {
        candidates.push({ path: binPath, source: "desktop" });
      }
    }
  }

  // VS Code / Cursor extension bundled codex binary
  const extRoots = [
    path.join(home, ".vscode", "extensions"),
    path.join(home, ".cursor", "extensions"),
  ];
  const binName = process.platform === "win32" ? "codex.exe" : "codex";
  for (const extRoot of extRoots) {
    if (!existsSync(extRoot)) continue;
    try {
      const entries = readdirSync(extRoot)
        .filter((d) => d.toLowerCase().startsWith("openai.chatgpt-"))
        .sort()
        .reverse();
      for (const dir of entries.slice(0, 3)) {
        const binDir = path.join(extRoot, dir, "bin");
        if (!existsSync(binDir)) continue;
        for (const sub of readdirSync(binDir)) {
          const full = path.join(binDir, sub, binName);
          if (existsSync(full)) {
            candidates.push({ path: full, source: "vscode" });
          }
        }
      }
    } catch {
      // ignore unreadable extension folders
    }
  }

  return candidates;
}

function probeBinary(
  candidate: CandidateBinary
): { ok: boolean; version: string | null; supportsAppServer: boolean; error: string | null } {
  try {
    const versionOut = execFileSync(candidate.path, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();

    let supportsAppServer = false;
    try {
      execFileSync(candidate.path, ["app-server", "--help"], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      supportsAppServer = true;
    } catch {
      supportsAppServer = false;
    }

    return {
      ok: true,
      version: versionOut || "unknown",
      supportsAppServer,
      error: supportsAppServer
        ? null
        : "Binary found, but `codex app-server` subcommand is unsupported. Please upgrade Codex CLI.",
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      version: null,
      supportsAppServer: false,
      error: message,
    };
  }
}

export function resolveCodexBinary(overridePath?: string): ResolvedCodexBinary {
  const candidates: CandidateBinary[] = [];
  const seen = new Set<string>();
  const pushUnique = (p: string | null | undefined, source: ResolvedCodexBinary["source"]) => {
    if (!p) return;
    const normalized = path.resolve(p);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push({ path: normalized, source });
  };

  pushUnique(overridePath ?? process.env.CODEX_DIRECTOR_BINARY ?? process.env.CODEX_CLI_PATH, "env");
  pushUnique(findInPath(), "path");
  pushUnique(findWindowsAppxBinary(), "appx");
  for (const extra of findDesktopAndIdeCandidates()) {
    pushUnique(extra.path, extra.source);
  }

  let lastError: string | null = null;
  for (const candidate of candidates) {
    const probe = probeBinary(candidate);
    if (probe.ok && probe.supportsAppServer) {
      return {
        found: true,
        path: candidate.path,
        source: candidate.source,
        version: probe.version,
        supportsAppServer: true,
        error: null,
        installHint: null,
      };
    }
    if (probe.error) {
      lastError = `${candidate.source} (${candidate.path}): ${probe.error}`;
    }
  }

  return {
    found: false,
    path: candidates[0]?.path ?? null,
    source: candidates[0]?.source ?? "none",
    version: null,
    supportsAppServer: false,
    error: lastError ?? "No usable Codex CLI binary found on this machine.",
    installHint: INSTALL_HINT,
  };
}
