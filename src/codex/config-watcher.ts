import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import type { AuthModeSummary, CodexConfigSummary } from "./protocol-types.js";
import { sanitizeEndpointLabel } from "./redact.js";

export interface ConfigWatcherOptions {
  codexHome?: string;
  ccSwitchHome?: string;
  keepDesktopPlugins?: boolean;
}

interface ParsedToml {
  model?: unknown;
  model_provider?: unknown;
  model_reasoning_effort?: unknown;
  model_catalog_json?: unknown;
  notify?: unknown;
  model_providers?: Record<string, Record<string, unknown>>;
  mcp_servers?: Record<string, Record<string, unknown>>;
  plugins?: Record<string, Record<string, unknown>>;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function resolveTilde(rawPath: string, homeDir: string): string {
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function hashFileMetadataAndContent(filePath: string, hash: ReturnType<typeof createHash>): void {
  if (!existsSync(filePath)) {
    hash.update(`missing:${filePath}\n`);
    return;
  }
  try {
    const st = statSync(filePath);
    hash.update(`file:${filePath}:${st.size}:${st.mtimeMs}\n`);
    // Hash content safely in memory without ever exposing or logging it.
    if (st.size <= 512 * 1024) {
      hash.update(readFileSync(filePath));
    }
  } catch {
    hash.update(`unreadable:${filePath}\n`);
  }
}

export class CodexConfigWatcher {
  readonly codexHome: string;
  readonly ccSwitchHome: string;
  readonly keepDesktopPlugins: boolean;

  constructor(options: ConfigWatcherOptions = {}) {
    const home = os.homedir();
    this.codexHome =
      options.codexHome ??
      process.env.CODEX_HOME ??
      path.join(home, ".codex");
    this.ccSwitchHome =
      options.ccSwitchHome ??
      path.join(home, ".cc-switch");
    this.keepDesktopPlugins =
      options.keepDesktopPlugins ??
      process.env.CODEX_DIRECTOR_KEEP_DESKTOP_PLUGINS === "1";
  }

  /**
   * Read-only inspection of ~/.codex/config.toml, ~/.codex/auth.json, and CC Switch catalog.
   * Never mutates user or CC Switch files and never returns raw credentials.
   */
  inspect(): CodexConfigSummary {
    const configPath = path.join(this.codexHome, "config.toml");
    const authPath = path.join(this.codexHome, "auth.json");
    const configExists = existsSync(configPath);
    const authExists = existsSync(authPath);
    const warnings: string[] = [];

    let parsed: ParsedToml = {};
    if (configExists) {
      try {
        parsed = parseToml(readFileSync(configPath, "utf8")) as unknown as ParsedToml;
      } catch (err) {
        warnings.push(
          `Failed to parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const modelProvider = asString(parsed.model_provider);
    const activeModel = asString(parsed.model);
    const reasoningEffort = asString(parsed.model_reasoning_effort);
    const catalogRaw = asString(parsed.model_catalog_json);

    const providerBlock =
      modelProvider && parsed.model_providers
        ? parsed.model_providers[modelProvider]
        : undefined;

    const wireApi = asString(providerBlock?.wire_api);
    const requiresOpenaiAuth = asBoolean(providerBlock?.requires_openai_auth);
    const rawBaseUrl = asString(providerBlock?.base_url);
    const endpointHost = sanitizeEndpointLabel(rawBaseUrl);

    // Check CC Switch presence without reading sensitive databases
    const ccSwitchDetected =
      existsSync(this.ccSwitchHome) ||
      Boolean(catalogRaw && catalogRaw.toLowerCase().includes("cc-switch"));

    // Read available model slugs from model_catalog_json if configured
    const availableModels: string[] = [];
    let resolvedCatalogPath: string | null = null;
    if (catalogRaw) {
      resolvedCatalogPath = resolveTilde(catalogRaw, os.homedir());
      if (existsSync(resolvedCatalogPath)) {
        try {
          const catalogObj = JSON.parse(readFileSync(resolvedCatalogPath, "utf8")) as {
            models?: Array<{ slug?: unknown }>;
          };
          if (Array.isArray(catalogObj.models)) {
            for (const entry of catalogObj.models) {
              const slug = asString(entry?.slug);
              if (slug && !availableModels.includes(slug)) {
                availableModels.push(slug);
              }
            }
          }
        } catch {
          warnings.push("Could not parse model_catalog_json referenced in config.toml.");
        }
      }
    }

    // Determine high-level auth mode (strictly without reading or echoing secrets)
    let authMode: AuthModeSummary = "unconfigured";
    if (rawBaseUrl && modelProvider && modelProvider !== "openai") {
      authMode = "third_party_relay";
    } else if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) {
      authMode = "api_key";
    } else if (authExists) {
      try {
        const authKeys = Object.keys(
          JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>
        );
        if (authKeys.includes("OPENAI_API_KEY") && !authKeys.includes("tokens")) {
          authMode = rawBaseUrl ? "third_party_relay" : "api_key";
        } else if (authKeys.length > 0) {
          authMode = "chatgpt_oauth";
        }
      } catch {
        authMode = "api_key";
      }
    } else if (requiresOpenaiAuth === false && rawBaseUrl) {
      authMode = "third_party_relay";
    }

    // Compatibility checks for third-party relays
    if (wireApi && wireApi.toLowerCase() !== "responses") {
      warnings.push(
        `Provider "${modelProvider ?? "custom"}" uses wire_api="${wireApi}". Modern Codex CLI only supports wire_api="responses". Update your CC Switch or config.toml provider.`
      );
    }
    if (modelProvider && modelProvider !== "openai" && !rawBaseUrl) {
      warnings.push(
        `Custom provider "${modelProvider}" has no base_url set in config.toml.`
      );
    }

    // Compute clean -c overrides to suppress Codex Desktop background pipe noise
    const desktopNoiseFlags: string[] = [];
    if (!this.keepDesktopPlugins) {
      if (Array.isArray(parsed.notify) && parsed.notify.length > 0) {
        desktopNoiseFlags.push("-c", "notify=[]");
      }
      if (parsed.mcp_servers && "node_repl" in parsed.mcp_servers) {
        desktopNoiseFlags.push("-c", "mcp_servers.node_repl.enabled=false");
      }
    }

    // Compute hot-reload fingerprint across config.toml, auth.json, and catalog
    const fpHash = createHash("sha256");
    hashFileMetadataAndContent(configPath, fpHash);
    hashFileMetadataAndContent(authPath, fpHash);
    if (resolvedCatalogPath) {
      hashFileMetadataAndContent(resolvedCatalogPath, fpHash);
    }
    fpHash.update(`keepDesktop:${this.keepDesktopPlugins}`);

    return {
      codexHome: this.codexHome,
      configExists,
      authExists,
      ccSwitchDetected,
      authMode,
      modelProvider,
      activeModel,
      reasoningEffort,
      wireApi,
      requiresOpenaiAuth,
      endpointHost,
      availableModels,
      desktopNoiseFlags,
      desktopNoiseSuppressed: desktopNoiseFlags.length > 0,
      warnings,
      fingerprint: fpHash.digest("hex").slice(0, 16),
    };
  }
}
