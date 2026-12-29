import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");

mkdirSync(distDir, { recursive: true });

const shared = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  sourcemap: false,
  minify: false,
  banner: {
    js: [
      'import { createRequire as __cdCreateRequire } from "node:module";',
      "const require = __cdCreateRequire(import.meta.url);",
    ].join("\n"),
  },
};

await Promise.all([
  build({
    ...shared,
    entryPoints: [path.join(rootDir, "src", "server.ts")],
    outfile: path.join(distDir, "server.mjs"),
  }),
  build({
    ...shared,
    entryPoints: [path.join(rootDir, "src", "hooks", "guard-hook.ts")],
    outfile: path.join(distDir, "guard-hook.mjs"),
  }),
]);

console.log("[codex-director] Built dist/server.mjs and dist/guard-hook.mjs");
