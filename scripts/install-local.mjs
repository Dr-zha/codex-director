import { cpSync, existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const targetDir =
  process.argv[2] ||
  path.join(os.homedir(), ".gemini", "config", "plugins", "codex-director");

const requiredArtifacts = [
  "dist/server.mjs",
  "dist/guard-hook.mjs",
  "dist/ui/dashboard.html",
];

for (const rel of requiredArtifacts) {
  if (!existsSync(path.join(rootDir, rel))) {
    console.error(
      `Missing build artifact: ${rel}. Run "npm run build" before installing.`
    );
    process.exit(1);
  }
}

const filesToCopy = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "README.zh-CN.md",
  "LICENSE",
  "assets",
  "rules",
  "skills",
  "dist",
];

// Overwrite files in-place so reinstalling works even while Antigravity has the directory open on Windows.
mkdirSync(targetDir, { recursive: true });

for (const entry of filesToCopy) {
  const src = path.join(rootDir, entry);
  if (!existsSync(src)) continue;
  const dst = path.join(targetDir, entry);
  cpSync(src, dst, { recursive: true, force: true });
}

console.log(`[codex-director] Installed plugin bundle to: ${targetDir}`);
