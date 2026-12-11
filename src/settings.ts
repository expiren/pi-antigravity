import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";

const SETTINGS_FILE = "pi-antigravity.json";
const LEGACY_ACCOUNTS_FILE = "antigravity-accounts.json";

type Settings = Record<string, unknown>;

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || getAgentDir();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      isObject(value) &&
      value.version === 1 &&
      (value.accounts === undefined || isObject(value.accounts))
    ) {
      return value;
    }
  } catch {
    // Never include file contents: settings contain OAuth credentials.
  }
  throw new Error(`Refusing to overwrite unreadable or unsupported settings: ${path}`);
}

function writeSettings(path: string, settings: Settings): void {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(settings, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, path);
  } finally {
    if (existsSync(tempPath)) unlinkSync(tempPath);
  }
}

/** One private store for account credentials and tool preferences. */
export function loadAntigravitySettings(): Settings {
  const path = join(agentDir(), SETTINGS_FILE);
  const settings = readSettings(path);
  const legacyPath = join(agentDir(), LEGACY_ACCOUNTS_FILE);
  if (!existsSync(legacyPath) || settings.legacyAccountsMigrated === true) return settings;

  const legacy = readSettings(legacyPath);
  if (
    !isObject(legacy.accounts) ||
    Object.values(legacy.accounts).some(
      (account) => !isObject(account) || typeof account.refresh !== "string" || !account.refresh,
    )
  ) {
    throw new Error("Refusing to migrate invalid Antigravity accounts");
  }
  const merged = {
    ...legacy,
    ...settings,
    version: 1,
    legacyAccountsMigrated: true,
    accounts: { ...legacy.accounts, ...(isObject(settings.accounts) ? settings.accounts : {}) },
  };
  // Reads leave the V3 store untouched; explicit updates commit the unified copy.
  return merged;
}

/** Re-read before patching so account and tool writes preserve each other's fields. */
export function updateAntigravitySettings(patch: Settings): void {
  const settings = loadAntigravitySettings();
  writeSettings(join(agentDir(), SETTINGS_FILE), { ...settings, ...patch, version: 1 });
}

export const ACCOUNT_ROUTING_MODES = ["sticky-failover", "active-only", "pool"] as const;
export type AccountRoutingMode = (typeof ACCOUNT_ROUTING_MODES)[number];
export const DEFAULT_ACCOUNT_ROUTING: AccountRoutingMode = "sticky-failover";

export function parseAccountRoutingMode(value: unknown): AccountRoutingMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  for (const mode of ACCOUNT_ROUTING_MODES) {
    if (mode === normalized) return mode;
  }
  return undefined;
}

/**
 * Resolve multi-account routing mode:
 * ANTIGRAVITY_ACCOUNT_ROUTING env (case-insensitive) -> pi-antigravity.json `accountRouting` -> `"sticky-failover"`.
 * Invalid values fall back cleanly to `"sticky-failover"`.
 */
export function resolveAccountRoutingMode(): AccountRoutingMode {
  const envRaw = process.env.ANTIGRAVITY_ACCOUNT_ROUTING ?? process.env.NOAGY_ACCOUNT_ROUTING;
  if (envRaw !== undefined && envRaw.trim() !== "") {
    return parseAccountRoutingMode(envRaw) ?? DEFAULT_ACCOUNT_ROUTING;
  }
  try {
    const fromSettings = parseAccountRoutingMode(loadAntigravitySettings().accountRouting);
    if (fromSettings) return fromSettings;
  } catch {
    // Unreadable settings fall back cleanly here; store callers surface corruption.
  }
  return DEFAULT_ACCOUNT_ROUTING;
}

/**
 * Sticky-failover per-request rollover hop limit from `ANTIGRAVITY_MAX_STICKY_HOPS`
 * (default 2, bounded 1..5).
 */
export function resolveMaxStickyHops(): number {
  const raw = process.env.ANTIGRAVITY_MAX_STICKY_HOPS ?? process.env.NOAGY_MAX_STICKY_HOPS;
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return 2;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return 2;
  return Math.max(1, Math.min(5, parsed));
}
