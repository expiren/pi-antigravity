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

export const MAX_STICKY_HOPS_MIN = 0;
export const MAX_STICKY_HOPS_MAX = 50;
export const DEFAULT_MAX_STICKY_HOPS = 2;
export const STREAM_MAX_ACCOUNT_CHANGES_MIN = 0;
export const STREAM_MAX_ACCOUNT_CHANGES_MAX = 50;
export const DEFAULT_STREAM_MAX_ACCOUNT_CHANGES = 3;


export const IMAGE_ACCOUNT_ROUTING_MODES = ["sticky-separate", "shared", "active-only"] as const;
export type ImageAccountRoutingMode = (typeof IMAGE_ACCOUNT_ROUTING_MODES)[number];

export type ImageRuntimeSettings = {
  imageAccountRouting: ImageAccountRoutingMode;
  imageSwitchOnQuota: boolean;
  imageRetriesPerAccount: number;
  imageRetryDelayMs: number;
  imageMaxAccountSwitches: number;
  imageAllowFallback: boolean;
};

export const DEFAULT_IMAGE_SETTINGS: Readonly<ImageRuntimeSettings> = {
  imageAccountRouting: "sticky-separate",
  imageSwitchOnQuota: true,
  imageRetriesPerAccount: 1,
  imageRetryDelayMs: 1000,
  imageMaxAccountSwitches: 5,
  imageAllowFallback: false,
};

function parseBoundedInt(value: unknown, min: number, max: number): number | undefined {
  let num: number;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    num = Number(value.trim());
  } else {
    return undefined;
  }
  if (!Number.isFinite(num)) return undefined;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

export function parseImageAccountRoutingMode(value: unknown): ImageAccountRoutingMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  for (const mode of IMAGE_ACCOUNT_ROUTING_MODES) {
    if (mode === normalized) return mode;
  }
  return undefined;
}

function sanitizeRoutingFields(settings: Settings): Settings {
  const hasAny =
    settings.accountRouting !== undefined ||
    settings.accountRoutingOverrides !== undefined ||
    settings.imageActiveAccountId !== undefined ||
    settings.maxStickyHops !== undefined ||
    settings.streamMaxAccountChanges !== undefined ||
    settings.imageAccountRouting !== undefined ||
    settings.imageSwitchOnQuota !== undefined ||
    settings.imageRetriesPerAccount !== undefined ||
    settings.imageRetryDelayMs !== undefined ||
    settings.imageMaxAccountSwitches !== undefined ||
    settings.imageAllowFallback !== undefined;
  if (!hasAny) return settings;

  const next = { ...settings };
  if (next.accountRouting !== undefined) {
    const parsedGlobal = parseAccountRoutingMode(next.accountRouting);
    if (parsedGlobal) next.accountRouting = parsedGlobal;
    else delete next.accountRouting;
  }
  if (next.accountRoutingOverrides !== undefined) {
    const parsedOverrides = parseAccountRoutingOverrides(next.accountRoutingOverrides);
    if (Object.keys(parsedOverrides).length > 0) next.accountRoutingOverrides = parsedOverrides;
    else delete next.accountRoutingOverrides;
  }
  if (next.imageActiveAccountId !== undefined) {
    const trimmed =
      typeof next.imageActiveAccountId === "string" ? next.imageActiveAccountId.trim() : "";
    if (trimmed) next.imageActiveAccountId = trimmed;
    else delete next.imageActiveAccountId;
  }
  if (next.maxStickyHops !== undefined) {
    const parsed = parseBoundedInt(next.maxStickyHops, MAX_STICKY_HOPS_MIN, MAX_STICKY_HOPS_MAX);
    if (parsed !== undefined) next.maxStickyHops = parsed;
    else delete next.maxStickyHops;
  }
  if (next.streamMaxAccountChanges !== undefined) {
    const parsed = parseBoundedInt(
      next.streamMaxAccountChanges,
      STREAM_MAX_ACCOUNT_CHANGES_MIN,
      STREAM_MAX_ACCOUNT_CHANGES_MAX,
    );
    if (parsed !== undefined) next.streamMaxAccountChanges = parsed;
    else delete next.streamMaxAccountChanges;
  }
  if (next.imageAccountRouting !== undefined) {
    const parsed = parseImageAccountRoutingMode(next.imageAccountRouting);
    if (parsed) next.imageAccountRouting = parsed;
    else delete next.imageAccountRouting;
  }
  if (next.imageSwitchOnQuota !== undefined && typeof next.imageSwitchOnQuota !== "boolean") {
    delete next.imageSwitchOnQuota;
  }
  if (next.imageRetriesPerAccount !== undefined) {
    const parsed = parseBoundedInt(next.imageRetriesPerAccount, 0, 5);
    if (parsed !== undefined) next.imageRetriesPerAccount = parsed;
    else delete next.imageRetriesPerAccount;
  }
  if (next.imageRetryDelayMs !== undefined) {
    const parsed = parseBoundedInt(next.imageRetryDelayMs, 0, 30_000);
    if (parsed !== undefined) next.imageRetryDelayMs = parsed;
    else delete next.imageRetryDelayMs;
  }
  if (next.imageMaxAccountSwitches !== undefined) {
    const parsed = parseBoundedInt(next.imageMaxAccountSwitches, 0, 50);
    if (parsed !== undefined) next.imageMaxAccountSwitches = parsed;
    else delete next.imageMaxAccountSwitches;
  }
  if (next.imageAllowFallback !== undefined && typeof next.imageAllowFallback !== "boolean") {
    delete next.imageAllowFallback;
  }
  return next;
}

/** One private store for account credentials and tool preferences. */
export function loadAntigravitySettings(): Settings {
  const path = join(agentDir(), SETTINGS_FILE);
  const settings = readSettings(path);
  const legacyPath = join(agentDir(), LEGACY_ACCOUNTS_FILE);
  if (!existsSync(legacyPath) || settings.legacyAccountsMigrated === true) {
    return sanitizeRoutingFields(settings);
  }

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
  return sanitizeRoutingFields(merged);
}

/** Re-read before patching so account and tool writes preserve each other's fields. */
export function updateAntigravitySettings(patch: Settings): void {
  const settings = loadAntigravitySettings();
  const next = sanitizeRoutingFields({ ...settings, ...patch, version: 1 });
  writeSettings(join(agentDir(), SETTINGS_FILE), next);
}

export const ACCOUNT_ROUTING_MODES = ["sticky-failover", "active-only", "pool"] as const;
export type AccountRoutingMode = (typeof ACCOUNT_ROUTING_MODES)[number];
export const DEFAULT_ACCOUNT_ROUTING: AccountRoutingMode = "sticky-failover";
export type AccountRoutingSource = "env" | "account" | "global" | "default";

export type ResolvedAccountRouting = {
  mode: AccountRoutingMode;
  source: AccountRoutingSource;
  envMode?: AccountRoutingMode;
  globalMode: AccountRoutingMode;
  accountOverride?: AccountRoutingMode;
};

export function parseAccountRoutingMode(value: unknown): AccountRoutingMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  for (const mode of ACCOUNT_ROUTING_MODES) {
    if (mode === normalized) return mode;
  }
  return undefined;
}

export function parseAccountRoutingOverrides(value: unknown): Record<string, AccountRoutingMode> {
  if (!isObject(value)) return {};
  const overrides: Record<string, AccountRoutingMode> = {};
  for (const [rawId, rawMode] of Object.entries(value)) {
    const id = rawId.trim();
    const parsed = parseAccountRoutingMode(rawMode);
    if (id && parsed) {
      overrides[id] = parsed;
    }
  }
  return overrides;
}

export function listAccountRoutingOverrides(): Record<string, AccountRoutingMode> {
  try {
    return parseAccountRoutingOverrides(loadAntigravitySettings().accountRoutingOverrides);
  } catch {
    return {};
  }
}

export function activeRoutingEnvVar(): { name: string; value: string } | undefined {
  const primary = process.env.ANTIGRAVITY_ACCOUNT_ROUTING;
  if (primary !== undefined && primary.trim() !== "") {
    return { name: "ANTIGRAVITY_ACCOUNT_ROUTING", value: primary.trim() };
  }
  const legacy = process.env.NOAGY_ACCOUNT_ROUTING;
  if (legacy !== undefined && legacy.trim() !== "") {
    return { name: "NOAGY_ACCOUNT_ROUTING", value: legacy.trim() };
  }
  return undefined;
}

/**
 * Resolve multi-account routing details for an account (or current `activeAccountId` if omitted):
 * env var (`env`) -> `accountRoutingOverrides[accountId]` (`account`) -> `accountRouting` (`global`) -> `"sticky-failover"` (`default`).
 */
export function resolveAccountRouting(accountId?: string): ResolvedAccountRouting {
  let settings: Settings = {};
  try {
    settings = loadAntigravitySettings();
  } catch {
    // Unreadable settings fall back cleanly here; store callers surface corruption.
  }

  const globalParsed = parseAccountRoutingMode(settings.accountRouting);
  const globalMode = globalParsed ?? DEFAULT_ACCOUNT_ROUTING;
  const overrides = parseAccountRoutingOverrides(settings.accountRoutingOverrides);

  const rawTarget =
    accountId !== undefined
      ? accountId
      : typeof settings.activeAccountId === "string"
        ? settings.activeAccountId
        : undefined;
  const targetId = rawTarget?.trim();
  const accountOverride = targetId
    ? (overrides[targetId] ?? overrides[targetId.toLowerCase()])
    : undefined;

  const envEntry = activeRoutingEnvVar();
  if (envEntry) {
    const envMode = parseAccountRoutingMode(envEntry.value) ?? DEFAULT_ACCOUNT_ROUTING;
    return {
      mode: envMode,
      source: "env",
      envMode,
      globalMode,
      accountOverride,
    };
  }

  if (accountOverride) {
    return {
      mode: accountOverride,
      source: "account",
      globalMode,
      accountOverride,
    };
  }

  if (globalParsed) {
    return {
      mode: globalParsed,
      source: "global",
      globalMode,
    };
  }

  return {
    mode: DEFAULT_ACCOUNT_ROUTING,
    source: "default",
    globalMode,
  };
}

/**
 * Resolve multi-account routing mode:
 * ANTIGRAVITY_ACCOUNT_ROUTING env (case-insensitive) -> per-account override -> pi-antigravity.json `accountRouting` -> `"sticky-failover"`.
 * Invalid values fall back cleanly to `"sticky-failover"`.
 */
export function resolveAccountRoutingMode(accountId?: string): AccountRoutingMode {
  return resolveAccountRouting(accountId).mode;
}

export function setGlobalAccountRouting(
  mode: AccountRoutingMode,
  options?: { clearOverrides?: boolean },
): void {
  const validMode = parseAccountRoutingMode(mode);
  if (!validMode) {
    throw new Error(`Unsupported account routing mode: ${String(mode)}`);
  }
  updateAntigravitySettings({
    accountRouting: validMode,
    ...(options?.clearOverrides ? { accountRoutingOverrides: undefined } : {}),
  });
}

export function setAccountRoutingOverride(accountId: string, mode?: AccountRoutingMode): void {
  const id = accountId.trim();
  if (!id) {
    throw new Error("Account ID is required to configure a per-account routing override.");
  }
  let validMode: AccountRoutingMode | undefined;
  if (mode !== undefined) {
    validMode = parseAccountRoutingMode(mode);
    if (!validMode) {
      throw new Error(`Unsupported account routing mode: ${String(mode)}`);
    }
  }
  const overrides = parseAccountRoutingOverrides(loadAntigravitySettings().accountRoutingOverrides);
  if (validMode === undefined) {
    delete overrides[id];
  } else {
    overrides[id] = validMode;
  }
  updateAntigravitySettings({
    accountRoutingOverrides: Object.keys(overrides).length > 0 ? overrides : undefined,
  });
}

export function activeMaxStickyHopsEnvVar(): { name: string; value: string } | undefined {
  const primary = process.env.ANTIGRAVITY_MAX_STICKY_HOPS;
  if (primary !== undefined && primary.trim() !== "") {
    return { name: "ANTIGRAVITY_MAX_STICKY_HOPS", value: primary.trim() };
  }
  const legacy = process.env.NOAGY_MAX_STICKY_HOPS;
  if (legacy !== undefined && legacy.trim() !== "") {
    return { name: "NOAGY_MAX_STICKY_HOPS", value: legacy.trim() };
  }
  return undefined;
}

/**
 * Sticky-failover per-request rollover hop limit:
 * `ANTIGRAVITY_MAX_STICKY_HOPS` env -> `pi-antigravity.json` `maxStickyHops` -> `2` (bounded 0..50).
 */
export function resolveMaxStickyHops(): number {
  const envEntry = activeMaxStickyHopsEnvVar();
  if (envEntry) {
    const parsedEnv = /^\d+$/.test(envEntry.value)
      ? parseBoundedInt(envEntry.value, MAX_STICKY_HOPS_MIN, MAX_STICKY_HOPS_MAX)
      : undefined;
    return parsedEnv ?? DEFAULT_MAX_STICKY_HOPS;
  }
  try {
    const saved = parseBoundedInt(
      loadAntigravitySettings().maxStickyHops,
      MAX_STICKY_HOPS_MIN,
      MAX_STICKY_HOPS_MAX,
    );
    if (saved !== undefined) return saved;
  } catch {
    // Unreadable settings fall back cleanly here; store callers surface corruption.
  }
  return DEFAULT_MAX_STICKY_HOPS;
}

export function setMaxStickyHops(hops: number | undefined): number {
  if (hops === undefined) {
    updateAntigravitySettings({ maxStickyHops: undefined });
    return DEFAULT_MAX_STICKY_HOPS;
  }
  const clamped = parseBoundedInt(hops, MAX_STICKY_HOPS_MIN, MAX_STICKY_HOPS_MAX);
  if (clamped === undefined) {
    throw new Error(`Invalid maxStickyHops value: ${String(hops)}`);
  }
  updateAntigravitySettings({ maxStickyHops: clamped });
  return clamped;
}

export function activeStreamMaxAccountChangesEnvVar(): { name: string; value: string } | undefined {
  const primary = process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES;
  if (primary !== undefined && primary.trim() !== "") {
    return { name: "ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES", value: primary.trim() };
  }
  const legacy = process.env.NOAGY_STREAM_MAX_ACCOUNT_CHANGES;
  if (legacy !== undefined && legacy.trim() !== "") {
    return { name: "NOAGY_STREAM_MAX_ACCOUNT_CHANGES", value: legacy.trim() };
  }
  return undefined;
}

/**
 * Per-stream account-change budget:
 * `ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES` env -> `pi-antigravity.json` `streamMaxAccountChanges` -> `max(3, resolveMaxStickyHops())` (bounded 0..50).
 */
export function resolveStreamMaxAccountChanges(): number {
  const envEntry = activeStreamMaxAccountChangesEnvVar();
  if (envEntry) {
    const parsedEnv = /^\d+$/.test(envEntry.value)
      ? parseBoundedInt(
          envEntry.value,
          STREAM_MAX_ACCOUNT_CHANGES_MIN,
          STREAM_MAX_ACCOUNT_CHANGES_MAX,
        )
      : undefined;
    return parsedEnv ?? DEFAULT_STREAM_MAX_ACCOUNT_CHANGES;
  }
  try {
    const saved = parseBoundedInt(
      loadAntigravitySettings().streamMaxAccountChanges,
      STREAM_MAX_ACCOUNT_CHANGES_MIN,
      STREAM_MAX_ACCOUNT_CHANGES_MAX,
    );
    if (saved !== undefined) return saved;
  } catch {
    // Unreadable settings fall back cleanly here; store callers surface corruption.
  }
  return Math.max(DEFAULT_STREAM_MAX_ACCOUNT_CHANGES, resolveMaxStickyHops());
}

export function setStreamMaxAccountChanges(limit: number | undefined): number {
  if (limit === undefined) {
    updateAntigravitySettings({ streamMaxAccountChanges: undefined });
    return Math.max(DEFAULT_STREAM_MAX_ACCOUNT_CHANGES, resolveMaxStickyHops());
  }
  const clamped = parseBoundedInt(
    limit,
    STREAM_MAX_ACCOUNT_CHANGES_MIN,
    STREAM_MAX_ACCOUNT_CHANGES_MAX,
  );
  if (clamped === undefined) {
    throw new Error(`Invalid streamMaxAccountChanges value: ${String(limit)}`);
  }
  updateAntigravitySettings({ streamMaxAccountChanges: clamped });
  return clamped;
}

export function resolveImageSettings(): ImageRuntimeSettings {
  let settings: Settings;
  try {
    settings = loadAntigravitySettings();
  } catch {
    return { ...DEFAULT_IMAGE_SETTINGS };
  }
  return {
    imageAccountRouting:
      parseImageAccountRoutingMode(settings.imageAccountRouting) ??
      DEFAULT_IMAGE_SETTINGS.imageAccountRouting,
    imageSwitchOnQuota:
      typeof settings.imageSwitchOnQuota === "boolean"
        ? settings.imageSwitchOnQuota
        : DEFAULT_IMAGE_SETTINGS.imageSwitchOnQuota,
    imageRetriesPerAccount:
      parseBoundedInt(settings.imageRetriesPerAccount, 0, 5) ??
      DEFAULT_IMAGE_SETTINGS.imageRetriesPerAccount,
    imageRetryDelayMs:
      parseBoundedInt(settings.imageRetryDelayMs, 0, 30_000) ??
      DEFAULT_IMAGE_SETTINGS.imageRetryDelayMs,
    imageMaxAccountSwitches:
      parseBoundedInt(settings.imageMaxAccountSwitches, 0, 50) ??
      DEFAULT_IMAGE_SETTINGS.imageMaxAccountSwitches,
    imageAllowFallback:
      typeof settings.imageAllowFallback === "boolean"
        ? settings.imageAllowFallback
        : DEFAULT_IMAGE_SETTINGS.imageAllowFallback,
  };
}

export function updateImageSettings(
  patch: Partial<ImageRuntimeSettings>,
): ImageRuntimeSettings {
  const update: Settings = {};
  if (patch.imageAccountRouting !== undefined) {
    const parsed = parseImageAccountRoutingMode(patch.imageAccountRouting);
    if (!parsed) {
      throw new Error(`Unsupported image account routing mode: ${String(patch.imageAccountRouting)}`);
    }
    update.imageAccountRouting = parsed;
  }
  if (patch.imageSwitchOnQuota !== undefined) {
    update.imageSwitchOnQuota = Boolean(patch.imageSwitchOnQuota);
  }
  if (patch.imageRetriesPerAccount !== undefined) {
    const parsed = parseBoundedInt(patch.imageRetriesPerAccount, 0, 5);
    if (parsed === undefined) {
      throw new Error(`Invalid imageRetriesPerAccount: ${String(patch.imageRetriesPerAccount)}`);
    }
    update.imageRetriesPerAccount = parsed;
  }
  if (patch.imageRetryDelayMs !== undefined) {
    const parsed = parseBoundedInt(patch.imageRetryDelayMs, 0, 30_000);
    if (parsed === undefined) {
      throw new Error(`Invalid imageRetryDelayMs: ${String(patch.imageRetryDelayMs)}`);
    }
    update.imageRetryDelayMs = parsed;
  }
  if (patch.imageMaxAccountSwitches !== undefined) {
    const parsed = parseBoundedInt(patch.imageMaxAccountSwitches, 0, 50);
    if (parsed === undefined) {
      throw new Error(`Invalid imageMaxAccountSwitches: ${String(patch.imageMaxAccountSwitches)}`);
    }
    update.imageMaxAccountSwitches = parsed;
  }
  if (patch.imageAllowFallback !== undefined) {
    update.imageAllowFallback = Boolean(patch.imageAllowFallback);
  }
  updateAntigravitySettings(update);
  return resolveImageSettings();
}

export function resetRuntimeSettings(): void {
  updateAntigravitySettings({
    accountRouting: undefined,
    accountRoutingOverrides: undefined,
    maxStickyHops: undefined,
    streamMaxAccountChanges: undefined,
    imageAccountRouting: undefined,
    imageSwitchOnQuota: undefined,
    imageRetriesPerAccount: undefined,
    imageRetryDelayMs: undefined,
    imageMaxAccountSwitches: undefined,
    imageAllowFallback: undefined,
  });
}
