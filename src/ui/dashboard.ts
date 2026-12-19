import type {
  ExtensionAPI,
  ExtensionCommandContext,
  KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import { isKeyRepeat, matchesKey, truncateToWidth } from "./tui-compat.js";
import {
  activateAccount,
  listAccounts,
  readAccountApiKeys,
  removeAccount,
  setImageActiveAccount,
  type AccountAccess,
} from "../auth/index.js";
import { loadAccountStore } from "../auth/accounts.js";
import { getLastDiagnostics, runWithDiagnostics, setLastError } from "../diagnostics/index.js";
import { formatHealthSummary, healthSummary } from "../health/report.js";
import {
  applyAntigravityCatalog,
  discoverAntigravityModels,
  getCurrentAntigravityCatalog,
  PROVIDER_ID,
  resolvedCatalog,
} from "../models/index.js";
import {
  ACCOUNT_ROUTING_MODES,
  DEFAULT_ACCOUNT_ROUTING,
  IMAGE_ACCOUNT_ROUTING_MODES,
  MAX_STICKY_HOPS_MAX,
  MAX_STICKY_HOPS_MIN,
  STREAM_MAX_ACCOUNT_CHANGES_MAX,
  STREAM_MAX_ACCOUNT_CHANGES_MIN,
  activeStreamMaxAccountChangesEnvVar,
  loadAntigravitySettings,
  activeMaxStickyHopsEnvVar,
  activeRoutingEnvVar,
  listAccountRoutingOverrides,
  resetRuntimeSettings,
  resolveAccountRouting,
  resolveImageSettings,
  resolveMaxStickyHops,
  resolveStreamMaxAccountChanges,
  setAccountRoutingOverride,
  setGlobalAccountRouting,
  setMaxStickyHops,
  setStreamMaxAccountChanges,
  updateImageSettings,
  type AccountRoutingMode,
  type AccountRoutingSource,
  type ImageAccountRoutingMode,
  type ResolvedAccountRouting,
} from "../settings.js";
import {
  getAntigravityToolStates,
  setAllAntigravityToolsEnabled,
  toggleAntigravityTool,
  type AntigravityToolName,
  type AntigravityToolState,
  type ToolActivationController,
} from "../tools/index.js";
import type { AccountUsage, ModelQuotaRow } from "../types/types.js";
import {
  createThemeColorizer,
  deriveUniqueShortLabels,
  fetchAccountModelsUsage,
  fetchAccountUsage,
  formatAccountRoutingLine,
  formatAccountsDashboard,
  formatQuotaBar,
  formatQuotaCountdown,
  plainDashboardColorizer,
  type DashboardAccountRow,
  type DashboardColorizer,
  type ThemeLike,
} from "../usage/index.js";
import { maskAccountLabel, maskEmail, redactSecrets } from "../utils/index.js";
import { emitCommandOutput } from "./output.js";

export type DashboardTabId = "accounts" | "models" | "tools" | "doctor" | "settings";

export const DASHBOARD_TABS: readonly {
  id: DashboardTabId;
  index: number;
  label: string;
}[] = [
  { id: "accounts", index: 1, label: "Accounts" },
  { id: "models", index: 2, label: "Models" },
  { id: "tools", index: 3, label: "Tools" },
  { id: "doctor", index: 4, label: "Doctor" },
  { id: "settings", index: 5, label: "Settings" },
];

export type DoctorSnapshot = {
  provider: string;
  activeAccountLabel: string;
  imageAccountLabel?: string;
  linkedAccountsCount: number;
  routingMode?: AccountRoutingMode;
  routingSource?: AccountRoutingSource;
  routingGlobalMode?: AccountRoutingMode;
  routingMaxStickyHops?: number;
  routingStreamMaxAccountChanges?: number;
  routingOverrides?: string[];
  imageSettingsSummary?: string;
  enabledTools: string[];
  totalToolsCount: number;
  resolvedRuntimeModel: string;
  matchedModelDebug: string;
  availableModels: string;
  endpoint: string;
  status?: number;
  latencyMs?: number;
  projectId: string;
  toolSchemaWarnings: string;
  error: string;
  healthReport?: string;
  selectedAccount?: string;
  selectionRuntimeModel?: string;
  rotationCount?: number;
  skipReasons?: Record<string, number>;
  selectionBasis?: string;
  lastRecoveryFailureClass?: string;
};

export type DashboardStatusToast = {
  text: string;
  tone: "info" | "success" | "warning";
};

export type DashboardResult =
  | { action: "switch"; target: DashboardAccountRow }
  | { action: "remove"; target: DashboardAccountRow }
  | { action: "close" };

export type DashboardActions = {
  onTabChange?: (tab: DashboardTabId) => void;
  onSwitchAccount?: (target: DashboardAccountRow) => void | Promise<void>;
  onRemoveAccount?: (target: DashboardAccountRow) => void | Promise<void>;
  onRefreshAccounts?: (target?: DashboardAccountRow) => void | Promise<void>;
  onRefreshModels?: () => void | Promise<void>;
  onToggleTool?: (name: AntigravityToolName) => void;
  onToggleAllTools?: () => void;
  onRefreshDoctor?: () => void;
  onRoutingChanged?: () => void;
  onSettingsChanged?: () => void;
};

export type DashboardComponentOptions = {
  initialTab?: DashboardTabId;
  showAllModels?: boolean;
  terminalRows?: number;
  tools?: AntigravityToolState[];
  doctor?: DoctorSnapshot;
  actions?: DashboardActions;
};

const MAX_VISIBLE_MODEL_ROWS = 10;
const DEFAULT_VISIBLE_ACCOUNT_ROWS = 7;

function safeDashboardError(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error)).replace(
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
    "[redacted-email]",
  );
}

export function buildDoctorSnapshot(
  pi?: ToolActivationController,
  runtimeModel?: string,
): DoctorSnapshot {
  const d = getLastDiagnostics();
  const store = loadAccountStore(true);
  const accounts = Object.values(store.accounts);
  const active = store.activeAccountId ? store.accounts[store.activeAccountId] : undefined;
  const activeAccountLabel = active ? maskAccountLabel(active.accountId, active.email) : "none";
  const effectiveImageId =
    store.imageActiveAccountId && store.accounts[store.imageActiveAccountId]
      ? store.imageActiveAccountId
      : store.activeAccountId;
  const imageAccount = effectiveImageId ? store.accounts[effectiveImageId] : undefined;
  const imageAccountLabel = !imageAccount
    ? "none"
    : active && imageAccount.accountId === active.accountId
      ? `${maskAccountLabel(imageAccount.accountId, imageAccount.email)} (same as active)`
      : maskAccountLabel(imageAccount.accountId, imageAccount.email);
  const toolStates = getAntigravityToolStates();
  const activeSessionSet =
    pi && typeof pi.getActiveTools === "function" ? new Set(pi.getActiveTools()) : undefined;
  const enabledTools = toolStates
    .filter((t) => (activeSessionSet ? activeSessionSet.has(t.name) && t.enabled : t.enabled))
    .map((t) => t.name);
  let healthReport: string;
  try {
    healthReport = formatHealthSummary(
      healthSummary(runtimeModel ?? d.resolvedRuntimeModel ?? "unknown"),
    );
  } catch (error) {
    healthReport = `health unavailable: ${safeDashboardError(error)}`;
  }
  const selectedAccount = d.healthSelection?.selectedAccount ?? "none";
  const resolvedRouting = resolveAccountRouting(active?.accountId);
  const routingMaxStickyHops = resolveMaxStickyHops();
  const routingStreamMaxAccountChanges = resolveStreamMaxAccountChanges();
  const routingOverrides = Object.entries(listAccountRoutingOverrides()).map(([id, mode]) => {
    const matched = store.accounts[id];
    const maskedLabel =
      maskEmail(matched?.email) || (id.includes("@") ? maskEmail(id) : "[redacted-account]");
    return `${maskedLabel}=${mode}`;
  });
  const img = resolveImageSettings();
  const imageSettingsSummary =
    `routing=${img.imageAccountRouting}, switchOn429=${img.imageSwitchOnQuota ? "on" : "off"}, ` +
    `retries=${img.imageRetriesPerAccount}, retryDelayMs=${img.imageRetryDelayMs}, ` +
    `maxSwitches=${img.imageMaxAccountSwitches}, fallback=${img.imageAllowFallback ? "on" : "off"}`;

  return {
    provider: PROVIDER_ID,
    activeAccountLabel: activeAccountLabel || "none",
    imageAccountLabel,
    linkedAccountsCount: accounts.length,
    routingMode: resolvedRouting.mode,
    routingSource: resolvedRouting.source,
    routingGlobalMode: resolvedRouting.globalMode,
    routingMaxStickyHops,
    routingStreamMaxAccountChanges,
    routingOverrides,
    imageSettingsSummary,
    enabledTools,
    totalToolsCount: toolStates.length,
    resolvedRuntimeModel: d.resolvedRuntimeModel || "none",
    matchedModelDebug: d.matchedModelDebug || "none",
    availableModels: d.availableModels || "none",
    endpoint: d.endpoint || "none",
    status: d.status,
    latencyMs: d.latencyMs,
    projectId: d.projectId || "none",
    toolSchemaWarnings: d.toolSchemaWarnings || "none",
    error: d.error ? safeDashboardError(d.error) : "none",
    healthReport,
    selectedAccount:
      selectedAccount === "none"
        ? "none"
        : selectedAccount.includes("@")
          ? maskEmail(selectedAccount)
          : "[redacted-account]",
    selectionRuntimeModel: d.healthSelection?.runtimeModel ?? "none",
    rotationCount: d.healthSelection?.rotationCount ?? 0,
    skipReasons: d.healthSelection?.skipReasons ?? {},
    selectionBasis: d.healthSelection?.basis ?? "unknown",
    lastRecoveryFailureClass: d.healthSelection?.lastFailureClass ?? "none",
  };
}

export function formatDoctorReport(snapshot: DoctorSnapshot): string {
  const lines = [
    `provider=${snapshot.provider}`,
    `lastResolvedRuntimeModel=${snapshot.resolvedRuntimeModel}`,
    `availableModels=${snapshot.availableModels}`,
    `matchedModel=${snapshot.matchedModelDebug}`,
    `lastEndpoint=${snapshot.endpoint}`,
    `lastStatus=${snapshot.status ?? "none"}`,
    `lastProjectId=${snapshot.projectId}`,
    `linkedAccounts=${snapshot.linkedAccountsCount || "none"}`,
    `activeAccount=${snapshot.activeAccountLabel}`,
    `imageAccount=${snapshot.imageAccountLabel ?? "none"}`,
    `routingMode=${snapshot.routingMode ?? DEFAULT_ACCOUNT_ROUTING}`,
    `routingSource=${snapshot.routingSource ?? "default"}`,
    `routingGlobalMode=${snapshot.routingGlobalMode ?? DEFAULT_ACCOUNT_ROUTING}`,
    `maxStickyHops=${snapshot.routingMaxStickyHops ?? resolveMaxStickyHops()}`,
    `streamMaxAccountChanges=${snapshot.routingStreamMaxAccountChanges ?? resolveStreamMaxAccountChanges()}`,
    `routingOverrides=${snapshot.routingOverrides?.length ?? 0}${
      snapshot.routingOverrides?.length ? ` (${snapshot.routingOverrides.join(",")})` : ""
    }`,
    `imageSettings=${snapshot.imageSettingsSummary ?? "none"}`,
    `enabledTools=${snapshot.enabledTools.length}/${snapshot.totalToolsCount} (${snapshot.enabledTools.join(",") || "none"})`,
    ...(snapshot.latencyMs !== undefined ? [`lastLatencyMs=${snapshot.latencyMs}`] : []),
    `toolSchemaWarnings=${snapshot.toolSchemaWarnings}`,
    `lastError=${snapshot.error}`,
    ...(snapshot.healthReport ? [snapshot.healthReport] : []),
    `selectedAccount=${snapshot.selectedAccount ?? "none"}`,
    `selectionRuntimeModel=${snapshot.selectionRuntimeModel ?? "none"}`,
    `rotationCount=${snapshot.rotationCount ?? 0}`,
    `skipReasons=${JSON.stringify(snapshot.skipReasons ?? {})}`,
    `selectionBasis=${snapshot.selectionBasis ?? "unknown"}`,
    `lastRecoveryFailureClass=${snapshot.lastRecoveryFailureClass ?? "none"}`,
    "transport=native-streamSimple",
    "runtimeCli=not-used",
    "commands=/antigravity /antigravity models /antigravity tools /antigravity doctor /antigravity settings /antigravity health [runtime-model]",
  ];
  return `Antigravity doctor\n${lines.join("\n")}`;
}

export function formatToolsReport(tools: AntigravityToolState[]): string {
  const enabledCount = tools.filter((t) => t.enabled).length;
  const lines = [
    `Antigravity tools (${enabledCount}/${tools.length} enabled)`,
    "",
    ...tools.map(
      (t) => `${t.enabled ? "[x]" : "[ ]"} ${t.name.padEnd(16)} ${t.label.padEnd(16)} ${t.summary}`,
    ),
  ];
  return lines.join("\n");
}

/**
 * Dynamic discovery is the same lightweight `fetchAvailableModels` RPC that backs
 * model listing, so refreshing models syncs Pi's catalog first.
 */
export async function refreshModelCatalog(
  ctx: ExtensionCommandContext,
  apiKey: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    if (typeof ctx.modelRegistry?.refresh === "function") {
      const result = await ctx.modelRegistry.refresh({
        force: true,
        allowNetwork: true,
        providers: [PROVIDER_ID],
      });
      if (result?.errors?.has(PROVIDER_ID)) throw result.errors.get(PROVIDER_ID)!;
      return { ok: true };
    }
    const discovered = await discoverAntigravityModels(apiKey);
    if (discovered.models.length > 0) {
      applyAntigravityCatalog(resolvedCatalog(discovered, getCurrentAntigravityCatalog()));
    }
    return { ok: true };
  } catch (error) {
    const msg = redactSecrets(error instanceof Error ? error.message : String(error));
    return { ok: false, error: msg };
  }
}

export function filterVisibleModels(models: ModelQuotaRow[], showAll: boolean): ModelQuotaRow[] {
  return showAll ? models : models.filter((m) => !/tab_|chat_/i.test(m.modelId));
}

export function formatModelsTab(
  activeRow: DashboardAccountRow | undefined,
  options?: {
    showAll?: boolean;
    selectedIndex?: number;
    maxRows?: number;
    refreshing?: boolean;
    colorizer?: DashboardColorizer;
    theme?: ThemeLike;
    now?: number;
  },
): string {
  const colorizer = options?.colorizer || plainDashboardColorizer;
  const th = options?.theme;
  const now = options?.now || Date.now();
  const showAll = Boolean(options?.showAll);
  const maxRows = options?.maxRows ?? MAX_VISIBLE_MODEL_ROWS;

  if (!activeRow) {
    return colorizer.dim("No linked Antigravity accounts. Run /login antigravity first.");
  }

  const lines: string[] = [];
  const accountText = colorizer.accountName(activeRow.shortLabel, true);
  const projectText = activeRow.usage?.projectId || "…";
  const viewMode = showAll ? "All Models" : "Common Models";
  const syncBadge =
    options?.refreshing || activeRow.loading
      ? th
        ? th.fg("warning", "  ⟳ Syncing catalog and quotas…")
        : "  ⟳ Syncing catalog and quotas…"
      : "";

  lines.push(
    `${colorizer.dim("Account:")} ${accountText}   ${colorizer.dim("Project:")} ${colorizer.modelName(projectText)}   ${colorizer.dim("View:")} ${colorizer.modelName(viewMode)}${syncBadge}`,
  );
  lines.push("");

  if (activeRow.loading && !activeRow.usage) {
    lines.push(colorizer.dim("Loading models and quotas…"));
    return lines.join("\n");
  }

  if (activeRow.error && !activeRow.usage) {
    lines.push(colorizer.countdown(`Failed to load: ${activeRow.error}`, true));
    return lines.join("\n");
  }

  const allModels = activeRow.usage?.models || [];
  const models = filterVisibleModels(allModels, showAll);

  if (models.length === 0) {
    lines.push(colorizer.dim("No model data available (press r to refresh)."));
    return lines.join("\n");
  }

  const clampedIndex = Math.max(0, Math.min(options?.selectedIndex ?? 0, models.length - 1));
  let start = 0;
  if (models.length > maxRows) {
    const half = Math.floor(maxRows / 2);
    start = Math.max(0, Math.min(clampedIndex - half, models.length - maxRows));
  }
  const visible = models.slice(start, start + maxRows);
  const idWidth = Math.min(28, Math.max(18, ...models.map((m) => m.modelId.length)));

  if (start > 0) {
    lines.push(colorizer.dim(`  ↑ ${start} more model${start === 1 ? "" : "s"} above`));
  }

  for (let i = 0; i < visible.length; i++) {
    const modelIndex = start + i;
    const m = visible[i];
    const isSelected = modelIndex === clampedIndex;
    const cursor = isSelected ? colorizer.cursor("▸ ") : "  ";
    const truncatedId =
      m.modelId.length > idWidth ? `${m.modelId.slice(0, idWidth - 1)}…` : m.modelId;
    const paddedId = truncatedId.padEnd(idWidth);
    const styledId = isSelected
      ? colorizer.accountName(paddedId, true)
      : colorizer.modelName(paddedId);

    const fraction = m.remainingFraction;
    const barRaw = formatQuotaBar(fraction, 8);
    const barStyled = colorizer.bar(fraction, barRaw);
    const remPct =
      fraction === undefined
        ? "  ?%"
        : `${String(Math.round(Math.max(0, Math.min(1, fraction)) * 100)).padStart(3)}%`;
    const pctStyled = colorizer.percent(fraction, remPct);
    const countdownRaw = formatQuotaCountdown("5h", m.resetTime, fraction, now);
    const countdownStyled = colorizer.countdown(
      countdownRaw,
      fraction !== undefined && fraction < 0.2,
    );

    const badges = [
      m.recommended ? "Rec" : "",
      m.supportsThinking ? "Think" : "",
      m.supportsImages ? "Image" : "",
    ].filter(Boolean);
    const badgeText = badges.length > 0 ? colorizer.dim(`  [${badges.join("·")}]`) : "";

    lines.push(`${cursor}${styledId}  ${barStyled} ${pctStyled} ${countdownStyled}${badgeText}`);
  }

  const remainingBelow = models.length - (start + visible.length);
  if (remainingBelow > 0) {
    lines.push(
      colorizer.dim(`  ↓ ${remainingBelow} more model${remainingBelow === 1 ? "" : "s"} below`),
    );
  }

  lines.push("");
  lines.push(
    colorizer.dim(
      `${models.length} model${models.length === 1 ? "" : "s"}${!showAll && allModels.length > models.length ? ` (${allModels.length - models.length} internal hidden; press a to show all)` : ""} · quota shared per model pool`,
    ),
  );

  return lines.join("\n");
}

export function formatToolsTab(
  tools: AntigravityToolState[],
  options?: {
    selectedIndex?: number;
    colorizer?: DashboardColorizer;
    theme?: ThemeLike;
  },
): string {
  const colorizer = options?.colorizer || plainDashboardColorizer;
  const th = options?.theme;
  const enabledCount = tools.filter((t) => t.enabled).length;

  const lines: string[] = [];
  lines.push(
    `${colorizer.dim("Status:")} ${colorizer.accountName(`${enabledCount} / ${tools.length} enabled`, enabledCount > 0)}  ${colorizer.dim("· Disabling removes from the current session; preference is remembered")}`,
  );
  lines.push("");

  const nameWidth = Math.max(15, ...tools.map((t) => t.name.length));

  for (let i = 0; i < tools.length; i++) {
    const tool = tools[i];
    const isSelected = options?.selectedIndex === i;
    const cursor = isSelected ? colorizer.cursor("▸ ") : "  ";
    const badgeRaw = tool.enabled ? "● Enabled" : "○ Disabled";
    const badge = tool.enabled
      ? th
        ? th.fg("success", badgeRaw)
        : colorizer.activeMarker(badgeRaw)
      : colorizer.dim(badgeRaw);
    const paddedName = tool.name.padEnd(nameWidth);
    const styledName = isSelected
      ? colorizer.accountName(paddedName, true)
      : tool.enabled
        ? colorizer.accountName(paddedName, false)
        : colorizer.dim(paddedName);
    const styledLabel = tool.enabled ? colorizer.modelName(tool.label) : colorizer.dim(tool.label);

    if (i > 0) lines.push("");
    lines.push(`${cursor}${badge}  ${styledName}  ${styledLabel}`);
    lines.push(`            ${colorizer.dim(tool.summary)}`);
  }

  return lines.join("\n");
}

export function formatDoctorTab(
  snapshot: DoctorSnapshot,
  options?: {
    colorizer?: DashboardColorizer;
    theme?: ThemeLike;
  },
): string {
  const colorizer = options?.colorizer || plainDashboardColorizer;
  const th = options?.theme;

  const statusText =
    snapshot.status === undefined
      ? "none"
      : `${snapshot.status}${snapshot.latencyMs !== undefined ? ` (${snapshot.latencyMs}ms)` : ""}`;
  const styledStatus =
    snapshot.status === undefined
      ? colorizer.dim(statusText)
      : snapshot.status >= 200 && snapshot.status < 300
        ? th
          ? th.fg("success", statusText)
          : statusText
        : th
          ? th.fg("warning", statusText)
          : statusText;

  const toolsSummary =
    snapshot.enabledTools.length > 0
      ? `${snapshot.enabledTools.length}/${snapshot.totalToolsCount} (${snapshot.enabledTools.join(", ")})`
      : `0/${snapshot.totalToolsCount} (all disabled)`;

  const overrides = snapshot.routingOverrides ?? [];
  const routingSummary = `${snapshot.routingMode ?? DEFAULT_ACCOUNT_ROUTING} (${
    snapshot.routingSource ?? "default"
  }), maxStickyHops=${snapshot.routingMaxStickyHops ?? resolveMaxStickyHops()}, streamMaxAccountChanges=${
    snapshot.routingStreamMaxAccountChanges ?? resolveStreamMaxAccountChanges()
  }, overrides=${overrides.length}${overrides.length > 0 ? ` (${overrides.join(", ")})` : ""}`;

  const rows: [string, string, boolean?][] = [
    ["Provider", `${snapshot.provider} (native-streamSimple)`],
    ["Account", `${snapshot.activeAccountLabel} (${snapshot.linkedAccountsCount} linked)`],
    ["Image account", snapshot.imageAccountLabel ?? "none"],
    ["Routing", routingSummary],
    ["Image settings", snapshot.imageSettingsSummary ?? "none"],
    ["Tools", toolsSummary],
    ["Last model", snapshot.resolvedRuntimeModel],
    ["Model debug", snapshot.matchedModelDebug],
    ["Model sample", snapshot.availableModels],
    ["Last endpoint", snapshot.endpoint],
    ["Last status", styledStatus, true],
    ["Last project", snapshot.projectId],
    ["Schema warn", snapshot.toolSchemaWarnings],
    ["Last error", snapshot.error],
    ...(snapshot.healthReport?.split("\n") ?? []).map((line, index): [string, string] => [
      index === 0 ? "Quota health" : "",
      line,
    ]),
    ["Sel. account", snapshot.selectedAccount ?? "none"],
    ["Sel. model", snapshot.selectionRuntimeModel ?? "none"],
    ["Rotations", String(snapshot.rotationCount ?? 0)],
    ["Skip reasons", JSON.stringify(snapshot.skipReasons ?? {})],
    ["Sel. basis", snapshot.selectionBasis ?? "unknown"],
    ["Last failure", snapshot.lastRecoveryFailureClass ?? "none"],
  ];

  const labelWidth = 16;
  return rows
    .map(([label, value, preStyled]) => {
      const paddedLabel = label.padEnd(labelWidth);
      const val = preStyled
        ? value
        : value === "none"
          ? colorizer.dim(value)
          : colorizer.modelName(value);
      return `  ${colorizer.dim(paddedLabel)}  ${val}`;
    })
    .join("\n");
}

export type SettingsRowId =
  | "chatRoutingMode"
  | "maxStickyHops"
  | "streamMaxAccountChanges"
  | "imageAccountRouting"
  | "imageSwitchOnQuota"
  | "imageRetriesPerAccount"
  | "imageRetryDelayMs"
  | "imageMaxAccountSwitches"
  | "imageAllowFallback"
  | "imageActiveAccount";

type SettingsRowItem = {
  id: SettingsRowId;
  section: "Chat Routing" | "Image Generation";
  label: string;
  value: string;
  note?: string;
};

const IMAGE_RETRY_DELAY_PRESETS = [0, 500, 1000, 2000, 5000] as const;
const IMAGE_MAX_SWITCHES_PRESETS = [0, 1, 2, 3, 5, 10, 20, 50] as const;

function resolveImageAccountSettingLabel(): { text: string; pinned: boolean } {
  try {
    const store = loadAccountStore(true);
    const active = store.activeAccountId ? store.accounts[store.activeAccountId] : undefined;
    const pinned =
      store.imageActiveAccountId && store.accounts[store.imageActiveAccountId]
        ? store.accounts[store.imageActiveAccountId]
        : undefined;
    if (pinned && (!active || pinned.accountId !== active.accountId)) {
      return { text: `${maskAccountLabel(pinned.accountId, pinned.email)} (pinned)`, pinned: true };
    }
    if (active) {
      return {
        text: `${maskAccountLabel(active.accountId, active.email)} (same as active)`,
        pinned: false,
      };
    }
  } catch {
    // Fall through to none if store is unreadable.
  }
  return { text: "none", pinned: false };
}

export function buildSettingsRows(): SettingsRowItem[] {
  const routing = resolveAccountRouting();
  const routingEnv = activeRoutingEnvVar();
  const hops = resolveMaxStickyHops();
  const hopsEnv = activeMaxStickyHopsEnvVar();
  const streamChanges = resolveStreamMaxAccountChanges();
  const streamChangesEnv = activeStreamMaxAccountChangesEnvVar();
  let savedStreamChanges: number | undefined;
  try {
    const raw = loadAntigravitySettings().streamMaxAccountChanges;
    savedStreamChanges = typeof raw === "number" ? raw : undefined;
  } catch {
    savedStreamChanges = undefined;
  }
  const image = resolveImageSettings();
  const imageAcct = resolveImageAccountSettingLabel();

  return [
    {
      id: "chatRoutingMode",
      section: "Chat Routing",
      label: "Chat routing mode",
      value: routing.globalMode,
      ...(routingEnv ? { note: `(env: ${routingEnv.name}=${routing.mode})` } : {}),
    },
    {
      id: "maxStickyHops",
      section: "Chat Routing",
      label: "Chat max account switches",
      value: String(hops),
      ...(hopsEnv ? { note: `(env: ${hopsEnv.name})` } : {}),
    },
    {
      id: "streamMaxAccountChanges",
      section: "Chat Routing",
      label: "Stream max account changes",
      value: String(streamChanges),
      ...(streamChangesEnv
        ? { note: `(env: ${streamChangesEnv.name}=${streamChanges})` }
        : savedStreamChanges === undefined
          ? { note: "(auto)" }
          : {}),
    },
    {
      id: "imageAccountRouting",
      section: "Image Generation",
      label: "Image account routing",
      value: image.imageAccountRouting,
    },
    {
      id: "imageSwitchOnQuota",
      section: "Image Generation",
      label: "Image switch on 429 / quota",
      value: image.imageSwitchOnQuota ? "ON" : "OFF",
    },
    {
      id: "imageRetriesPerAccount",
      section: "Image Generation",
      label: "Image retries per account",
      value: String(image.imageRetriesPerAccount),
    },
    {
      id: "imageRetryDelayMs",
      section: "Image Generation",
      label: "Image retry delay",
      value: `${image.imageRetryDelayMs}ms`,
    },
    {
      id: "imageMaxAccountSwitches",
      section: "Image Generation",
      label: "Image max account switches",
      value: String(image.imageMaxAccountSwitches),
    },
    {
      id: "imageAllowFallback",
      section: "Image Generation",
      label: "Image allow model fallback",
      value: image.imageAllowFallback ? "ON" : "OFF",
    },
    {
      id: "imageActiveAccount",
      section: "Image Generation",
      label: "Image active account",
      value: imageAcct.text,
      ...(imageAcct.pinned ? { note: "Enter to reset" } : {}),
    },
  ];
}

export function formatSettingsTab(options?: {
  selectedIndex?: number;
  maxRows?: number;
  colorizer?: DashboardColorizer;
  theme?: ThemeLike;
}): string {
  const colorizer = options?.colorizer || plainDashboardColorizer;
  const th = options?.theme;
  const rows = buildSettingsRows();
  const clampedIndex = Math.max(0, Math.min(options?.selectedIndex ?? 0, rows.length - 1));
  const maxRows = options?.maxRows;
  let start = 0;
  let end = rows.length;
  if (maxRows !== undefined && maxRows > 0 && rows.length > maxRows) {
    const half = Math.floor(maxRows / 2);
    start = Math.max(0, Math.min(clampedIndex - half, rows.length - maxRows));
    end = start + maxRows;
  }
  const visible = rows.slice(start, end);
  const labelWidth = 28;
  const lines: string[] = [];

  if (start > 0) {
    lines.push(colorizer.dim(`  ↑ ${start} more setting${start === 1 ? "" : "s"} above`));
  }

  let currentSection: string | undefined;
  for (let i = 0; i < visible.length; i++) {
    const rowIndex = start + i;
    const item = visible[i];
    if (item.section !== currentSection) {
      if (currentSection !== undefined) lines.push("");
      currentSection = item.section;
      lines.push(th ? th.bold(th.fg("accent", item.section)) : item.section);
    }
    const isSelected = options?.selectedIndex !== undefined && rowIndex === clampedIndex;
    const cursor = isSelected ? colorizer.cursor("▸ ") : "  ";
    const paddedLabel = item.label.padEnd(labelWidth);
    const styledLabel = isSelected
      ? colorizer.accountName(paddedLabel, true)
      : colorizer.dim(paddedLabel);
    const styledValue =
      item.value === "ON"
        ? th
          ? th.fg("success", item.value)
          : item.value
        : item.value === "OFF"
          ? colorizer.dim(item.value)
          : colorizer.modelName(item.value);
    const noteText = item.note ? `  ${colorizer.dim(item.note)}` : "";
    lines.push(`${cursor}${styledLabel}  ${styledValue}${noteText}`);
  }

  const remainingBelow = rows.length - end;
  if (remainingBelow > 0) {
    lines.push(
      colorizer.dim(`  ↓ ${remainingBelow} more setting${remainingBelow === 1 ? "" : "s"} below`),
    );
  }
  return lines.join("\n");
}

export function formatSettingsReport(): string {
  return `Antigravity settings\n\n${formatSettingsTab()}`;
}

type RoutingSelectionAction =
  | {
      scope: "global";
      mode: AccountRoutingMode;
    }
  | {
      scope: "account";
      accountId: string;
      label: string;
      mode?: AccountRoutingMode;
    };

type RoutingPickerState =
  | {
      step: "scope";
      targetAccountId: string;
      targetLabel: string;
      hasOverride: boolean;
      selectedOptionIndex: number;
    }
  | {
      step: "mode";
      scope: "account" | "global";
      targetAccountId: string;
      targetLabel: string;
      hasOverride: boolean;
      globalMode: AccountRoutingMode;
      selectedOptionIndex: number;
    };

type RoutingPickerOption = {
  value: string;
  label: string;
  description: string;
};

const ROUTING_MODE_DESCRIPTIONS: Record<AccountRoutingMode, string> = {
  "sticky-failover": "pin parallel work to active account; roll over on hard quota/auth",
  "active-only": "stay strictly on active account; never wake idle accounts",
  pool: "multi-account pool rotation and concurrent reservations",
};

function applyRoutingSelection(selection: RoutingSelectionAction): {
  text: string;
  tone: "success" | "warning";
  resolved: ResolvedAccountRouting;
} {
  if (selection.scope === "global") {
    setGlobalAccountRouting(selection.mode, { clearOverrides: true });
  } else {
    setAccountRoutingOverride(selection.accountId, selection.mode);
  }
  const targetAccountId = selection.scope === "account" ? selection.accountId : undefined;
  const resolved = resolveAccountRouting(targetAccountId);
  const envInfo = activeRoutingEnvVar();

  let summary: string;
  if (selection.scope === "global") {
    summary = `Routing set to ${selection.mode} for all accounts (overrides cleared)`;
  } else if (selection.mode === undefined) {
    summary = `Routing for ${selection.label} set to inherit global (${resolved.globalMode})`;
  } else {
    summary = `Routing override for ${selection.label} set to ${selection.mode}`;
  }

  if (envInfo && resolved.source === "env") {
    const savedBrief =
      selection.scope === "global"
        ? `global=${selection.mode}`
        : selection.mode === undefined
          ? `${selection.label} inherit`
          : `${selection.label}=${selection.mode}`;
    return {
      text: `✓ Saved ${savedBrief} (${envInfo.name} takes precedence until unset)`,
      tone: "warning",
      resolved,
    };
  }
  return {
    text: `✓ ${summary}`,
    tone: "success",
    resolved,
  };
}

/**
 * Terminal component for the multi-tab Antigravity control center.
 * Tabs:
 *  1. Accounts: quota bars, switch account, routing mode, unlink account
 *  2. Models: model quota table, refresh catalog & quotas
 *  3. Tools: enable/disable Antigravity tools with persistence
 *  4. Doctor: sanitized provider diagnostics
 */
export class AntigravityDashboardComponent {
  private rows: DashboardAccountRow[];
  private activeTab: DashboardTabId;
  private selectedIndex: number;
  private confirmDeleteIndex?: number;
  private routingSnapshot: ResolvedAccountRouting;
  private routingPicker?: RoutingPickerState;
  private selectedModelIndex = 0;
  private showAllModels: boolean;
  private modelsRefreshing = false;
  private tools: AntigravityToolState[];
  private selectedToolIndex = 0;
  private selectedSettingIndex = 0;
  private doctorSnapshot: DoctorSnapshot;
  private actions: DashboardActions;
  private statusToast?: DashboardStatusToast;
  private theme: ThemeLike;
  private keybindings: KeybindingsManager;
  private onDone: (result: DashboardResult) => void;
  private readonly terminalRowsOption?: number;
  private lastAccountsPageSize = DEFAULT_VISIBLE_ACCOUNT_ROWS;
  private cachedWidth?: number;
  private cachedTermRows?: number;
  private cachedLines?: string[];
  private settled = false;
  constructor(
    rows: DashboardAccountRow[],
    initialIndex: number,
    theme: ThemeLike,
    keybindings: KeybindingsManager,
    onDone: (result: DashboardResult) => void,
    options?: DashboardComponentOptions,
  ) {
    this.rows = rows;
    this.activeTab = options?.initialTab ?? "accounts";
    this.selectedIndex = Math.max(0, Math.min(initialIndex, Math.max(0, rows.length - 1)));
    this.showAllModels = Boolean(options?.showAllModels);
    this.tools = options?.tools ?? getAntigravityToolStates();
    this.doctorSnapshot = options?.doctor ?? buildDoctorSnapshot();
    this.actions = options?.actions ?? {};
    this.terminalRowsOption = options?.terminalRows;
    this.theme = theme;
    this.keybindings = keybindings;
    this.onDone = onDone;
    this.routingSnapshot = resolveAccountRouting(this.getActiveAccountRow()?.accountId);
    this.syncRoutingState(false);
  }

  private syncRoutingState(clearMissingOverrides: boolean): void {
    const overrides = listAccountRoutingOverrides();
    for (const row of this.rows) {
      if (Object.prototype.hasOwnProperty.call(overrides, row.accountId)) {
        row.routingOverride = overrides[row.accountId];
      } else if (clearMissingOverrides) {
        delete row.routingOverride;
      }
    }
    this.routingSnapshot = resolveAccountRouting(this.getActiveAccountRow()?.accountId);
  }

  getTab(): DashboardTabId {
    return this.activeTab;
  }

  setTab(tab: DashboardTabId): void {
    if (this.settled || this.activeTab === tab) return;
    this.activeTab = tab;
    this.confirmDeleteIndex = undefined;
    this.routingPicker = undefined;
    this.statusToast = undefined;
    this.syncRoutingState(false);
    this.invalidate();
    this.actions.onTabChange?.(tab);
  }

  setStatus(text: string, tone: DashboardStatusToast["tone"] = "info"): void {
    if (this.settled) return;
    this.statusToast = { text, tone };
    this.invalidate();
  }

  setModelsRefreshing(refreshing: boolean): void {
    if (this.settled) return;
    this.modelsRefreshing = refreshing;
    this.invalidate();
  }

  updateTools(tools: AntigravityToolState[]): void {
    if (this.settled) return;
    this.tools = tools;
    this.selectedToolIndex = Math.max(0, Math.min(this.selectedToolIndex, tools.length - 1));
    this.invalidate();
  }

  updateDoctor(snapshot: DoctorSnapshot): void {
    if (this.settled) return;
    this.doctorSnapshot = snapshot;
    this.invalidate();
  }

  updateRows(rows: DashboardAccountRow[], selectedIndex?: number): void {
    if (this.settled) return;
    this.rows = rows;
    if (selectedIndex !== undefined) {
      this.selectedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, rows.length - 1)));
    } else {
      this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, rows.length - 1)));
    }
    this.confirmDeleteIndex = undefined;
    this.routingPicker = undefined;
    this.syncRoutingState(false);
    this.invalidate();
  }

  updateRowUsage(index: number, usage: AccountUsage): void {
    if (this.settled || !this.rows[index]) return;
    this.rows[index].loading = false;
    this.rows[index].error = undefined;
    this.rows[index].usage = usage;
    this.invalidate();
  }

  setRowError(index: number, error: string): void {
    if (this.settled || !this.rows[index]) return;
    this.rows[index].loading = false;
    this.rows[index].error = error;
    this.invalidate();
  }

  private getActiveAccountRow(): DashboardAccountRow | undefined {
    return this.rows.find((r) => r.active) ?? this.rows[this.selectedIndex] ?? this.rows[0];
  }

  private getVisibleModelsCount(): number {
    const activeRow = this.getActiveAccountRow();
    const models = activeRow?.usage?.models || [];
    return filterVisibleModels(models, this.showAllModels).length;
  }

  private finish(result: DashboardResult): void {
    if (this.settled) return;
    this.settled = true;
    this.onDone(result);
  }

  private cycleTab(delta: number): void {
    const currentIdx = DASHBOARD_TABS.findIndex((t) => t.id === this.activeTab);
    const nextIdx = (currentIdx + delta + DASHBOARD_TABS.length) % DASHBOARD_TABS.length;
    this.setTab(DASHBOARD_TABS[nextIdx].id);
  }

  handleInput(data: string): void {
    if (this.settled) return;

    if (this.activeTab === "accounts" && this.routingPicker) {
      this.handleRoutingPickerInput(data);
      return;
    }

    // Esc / cancel: clear delete confirmation first, otherwise close TUI
    if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "q")) {
      if (this.confirmDeleteIndex !== undefined) {
        this.confirmDeleteIndex = undefined;
        this.invalidate();
        return;
      }
      this.finish({ action: "close" });
      return;
    }

    // Tab navigation: Tab / Shift+Tab / Left / Right / h / l / 1-5
    if (matchesKey(data, "tab") || matchesKey(data, "right") || matchesKey(data, "l")) {
      this.cycleTab(1);
      return;
    }
    if (matchesKey(data, "shift+tab") || matchesKey(data, "left") || matchesKey(data, "h")) {
      this.cycleTab(-1);
      return;
    }
    if (matchesKey(data, "1")) {
      this.setTab("accounts");
      return;
    }
    if (matchesKey(data, "2")) {
      this.setTab("models");
      return;
    }
    if (matchesKey(data, "3")) {
      this.setTab("tools");
      return;
    }
    if (matchesKey(data, "4")) {
      this.setTab("doctor");
      return;
    }
    if (matchesKey(data, "5")) {
      this.setTab("settings");
      return;
    }

    if (this.activeTab === "accounts") {
      this.handleAccountsInput(data);
      return;
    }
    if (this.activeTab === "models") {
      this.handleModelsInput(data);
      return;
    }
    if (this.activeTab === "tools") {
      this.handleToolsInput(data);
      return;
    }
    if (this.activeTab === "doctor") {
      this.handleDoctorInput(data);
      return;
    }
    if (this.activeTab === "settings") {
      this.handleSettingsInput(data);
    }
  }

  private handleAccountsInput(data: string): void {
    if (this.rows.length === 0) return;

    if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "k")) {
      this.confirmDeleteIndex = undefined;
      this.selectedIndex = (this.selectedIndex - 1 + this.rows.length) % this.rows.length;
      this.invalidate();
      return;
    }

    if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "j")) {
      this.confirmDeleteIndex = undefined;
      this.selectedIndex = (this.selectedIndex + 1) % this.rows.length;
      this.invalidate();
      return;
    }

    if (matchesKey(data, "pageup")) {
      this.confirmDeleteIndex = undefined;
      this.selectedIndex = Math.max(0, this.selectedIndex - this.lastAccountsPageSize);
      this.invalidate();
      return;
    }

    if (matchesKey(data, "pagedown")) {
      this.confirmDeleteIndex = undefined;
      this.selectedIndex = Math.min(
        this.rows.length - 1,
        this.selectedIndex + this.lastAccountsPageSize,
      );
      this.invalidate();
      return;
    }

    if (matchesKey(data, "g") || matchesKey(data, "home")) {
      this.confirmDeleteIndex = undefined;
      this.selectedIndex = 0;
      this.invalidate();
      return;
    }

    if (matchesKey(data, "shift+g") || matchesKey(data, "end")) {
      this.confirmDeleteIndex = undefined;
      this.selectedIndex = this.rows.length - 1;
      this.invalidate();
      return;
    }

    if (matchesKey(data, "r")) {
      this.confirmDeleteIndex = undefined;
      void this.actions.onRefreshAccounts?.(this.rows[this.selectedIndex]);
      return;
    }

    if (matchesKey(data, "m")) {
      if (isKeyRepeat(data)) return;
      const selected = this.rows[this.selectedIndex];
      if (!selected) return;
      this.confirmDeleteIndex = undefined;
      const resolved = resolveAccountRouting(selected.accountId);
      const hasOverride = Boolean(resolved.accountOverride ?? selected.routingOverride);
      this.routingPicker = {
        step: "scope",
        targetAccountId: selected.accountId,
        targetLabel: selected.shortLabel,
        hasOverride,
        selectedOptionIndex: 0,
      };
      this.invalidate();
      return;
    }

    if (matchesKey(data, "i")) {
      if (isKeyRepeat(data)) return;
      const selected = this.rows[this.selectedIndex];
      if (!selected) return;
      this.confirmDeleteIndex = undefined;
      try {
        const currentImageId = loadAccountStore(true).imageActiveAccountId;
        if (currentImageId === selected.accountId) {
          setImageActiveAccount(undefined);
          this.statusToast = {
            text: "✓ Reset image account to active account",
            tone: "success",
          };
        } else {
          const nextId = setImageActiveAccount(selected.accountId);
          this.statusToast = nextId
            ? {
                text: `✓ Image account pinned to ${selected.shortLabel} (chat stays on active)`,
                tone: "success",
              }
            : {
                text: `Image account follows active account (${selected.shortLabel})`,
                tone: "info",
              };
        }
        this.doctorSnapshot = buildDoctorSnapshot();
        this.invalidate();
        this.actions.onSettingsChanged?.();
      } catch (error) {
        this.statusToast = {
          text: `Image account update failed: ${safeDashboardError(error)}`,
          tone: "warning",
        };
        this.invalidate();
      }
      return;
    }

    if (this.keybindings.matches(data, "tui.select.confirm")) {
      const selected = this.rows[this.selectedIndex];
      if (!selected) return;
      if (this.actions.onSwitchAccount) {
        void this.actions.onSwitchAccount(selected);
      } else {
        this.finish({ action: "switch", target: selected });
      }
      return;
    }

    // Arm with d/x. Confirm with y so key-repeat cannot unlink.
    if (matchesKey(data, "d") || matchesKey(data, "x")) {
      if (isKeyRepeat(data) || this.confirmDeleteIndex === this.selectedIndex) return;
      this.confirmDeleteIndex = this.selectedIndex;
      this.invalidate();
      return;
    }

    if (matchesKey(data, "y") || matchesKey(data, "shift+y")) {
      if (isKeyRepeat(data)) return;
      if (this.confirmDeleteIndex === this.selectedIndex) {
        const selected = this.rows[this.selectedIndex];
        this.confirmDeleteIndex = undefined;
        if (!selected) return;
        if (this.actions.onRemoveAccount) {
          void this.actions.onRemoveAccount(selected);
        } else {
          this.finish({ action: "remove", target: selected });
        }
      }
      return;
    }

    // Any other key resets delete confirmation
    if (this.confirmDeleteIndex !== undefined) {
      this.confirmDeleteIndex = undefined;
      this.invalidate();
    }
  }

  private getRoutingPickerOptions(picker: RoutingPickerState): RoutingPickerOption[] {
    if (picker.step === "scope") {
      const resolved = resolveAccountRouting(picker.targetAccountId);
      const accountOverride = resolved.accountOverride;
      return [
        {
          value: "account",
          label: `Selected account (${picker.targetLabel})`,
          description: accountOverride
            ? `override: ${accountOverride}`
            : `inherits global (${resolved.globalMode})`,
        },
        {
          value: "global",
          label: "All accounts (global, clears overrides)",
          description: `current global: ${resolved.globalMode}`,
        },
      ];
    }

    const modeOptions: RoutingPickerOption[] = ACCOUNT_ROUTING_MODES.map((mode) => ({
      value: mode,
      label: mode,
      description: ROUTING_MODE_DESCRIPTIONS[mode],
    }));
    if (picker.scope === "account" && picker.hasOverride) {
      modeOptions.push({
        value: "inherit",
        label: `Inherit global (${picker.globalMode})`,
        description: "remove per-account override",
      });
    }
    return modeOptions;
  }

  private handleRoutingPickerInput(data: string): void {
    const picker = this.routingPicker;
    if (!picker) return;

    if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "q")) {
      this.routingPicker = undefined;
      this.invalidate();
      return;
    }

    const options = this.getRoutingPickerOptions(picker);
    if (options.length === 0) return;

    if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "k")) {
      picker.selectedOptionIndex =
        (picker.selectedOptionIndex - 1 + options.length) % options.length;
      this.invalidate();
      return;
    }

    if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "j")) {
      picker.selectedOptionIndex = (picker.selectedOptionIndex + 1) % options.length;
      this.invalidate();
      return;
    }

    if (this.keybindings.matches(data, "tui.select.confirm")) {
      const chosen = options[picker.selectedOptionIndex];
      if (!chosen) return;
      if (picker.step === "scope") {
        const chosenScope = chosen.value === "global" ? "global" : "account";
        const resolved = resolveAccountRouting(picker.targetAccountId);
        const hasOverride = Boolean(
          resolved.accountOverride ?? this.rows[this.selectedIndex]?.routingOverride,
        );
        const nextPicker: RoutingPickerState = {
          step: "mode",
          scope: chosenScope,
          targetAccountId: picker.targetAccountId,
          targetLabel: picker.targetLabel,
          hasOverride,
          globalMode: resolved.globalMode,
          selectedOptionIndex: 0,
        };
        const nextOptions = this.getRoutingPickerOptions(nextPicker);
        const currentValue =
          chosenScope === "global"
            ? resolved.globalMode
            : (resolved.accountOverride ?? resolved.globalMode);
        const defaultIdx = nextOptions.findIndex((o) => o.value === currentValue);
        if (defaultIdx >= 0) {
          nextPicker.selectedOptionIndex = defaultIdx;
        }
        this.routingPicker = nextPicker;
        this.invalidate();
        return;
      }

      const selection: RoutingSelectionAction =
        picker.scope === "global"
          ? { scope: "global", mode: chosen.value as AccountRoutingMode }
          : {
              scope: "account",
              accountId: picker.targetAccountId,
              label: picker.targetLabel,
              mode: chosen.value === "inherit" ? undefined : (chosen.value as AccountRoutingMode),
            };
      const outcome = applyRoutingSelection(selection);
      this.routingPicker = undefined;
      this.syncRoutingState(true);
      this.statusToast = { text: outcome.text, tone: outcome.tone };
      this.doctorSnapshot = buildDoctorSnapshot();
      this.invalidate();
      this.actions.onRoutingChanged?.();
    }
  }

  private renderRoutingPicker(colorizer: DashboardColorizer): string {
    const picker = this.routingPicker;
    if (!picker) return "";
    const th = this.theme;
    const options = this.getRoutingPickerOptions(picker);
    const titleScope =
      picker.step === "scope"
        ? picker.targetLabel
        : picker.scope === "global"
          ? "All accounts (global)"
          : `Account: ${picker.targetLabel}`;
    const stepTitle =
      picker.step === "scope" ? "Step 1/2 · Choose scope:" : "Step 2/2 · Choose routing mode:";

    const lines: string[] = [th.bold(th.fg("accent", `Configure routing (${titleScope})`))];
    const envInfo = activeRoutingEnvVar();
    if (envInfo) {
      lines.push(
        th.fg(
          "warning",
          `Notice: ${envInfo.name}=${envInfo.value} overrides saved config until unset.`,
        ),
      );
    }
    lines.push(colorizer.dim(stepTitle));
    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      const selected = i === picker.selectedOptionIndex;
      const cursor = selected ? colorizer.cursor("> ") : "  ";
      const label = selected ? th.bold(th.fg("accent", opt.label)) : opt.label;
      const desc = opt.description ? `  ${colorizer.dim(`— ${opt.description}`)}` : "";
      lines.push(`${cursor}${label}${desc}`);
    }
    return lines.join("\n");
  }

  private handleModelsInput(data: string): void {
    const count = this.getVisibleModelsCount();

    if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "k")) {
      if (count > 0) {
        this.selectedModelIndex = (this.selectedModelIndex - 1 + count) % count;
        this.invalidate();
      }
      return;
    }

    if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "j")) {
      if (count > 0) {
        this.selectedModelIndex = (this.selectedModelIndex + 1) % count;
        this.invalidate();
      }
      return;
    }

    if (matchesKey(data, "a")) {
      this.showAllModels = !this.showAllModels;
      const nextCount = this.getVisibleModelsCount();
      this.selectedModelIndex = Math.max(0, Math.min(this.selectedModelIndex, nextCount - 1));
      this.invalidate();
      return;
    }

    if (matchesKey(data, "r") || this.keybindings.matches(data, "tui.select.confirm")) {
      void this.actions.onRefreshModels?.();
    }
  }

  private handleToolsInput(data: string): void {
    if (this.tools.length === 0) return;

    if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "k")) {
      this.selectedToolIndex = (this.selectedToolIndex - 1 + this.tools.length) % this.tools.length;
      this.invalidate();
      return;
    }

    if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "j")) {
      this.selectedToolIndex = (this.selectedToolIndex + 1) % this.tools.length;
      this.invalidate();
      return;
    }

    if (matchesKey(data, "space") || this.keybindings.matches(data, "tui.select.confirm")) {
      const target = this.tools[this.selectedToolIndex];
      if (!target) return;
      if (this.actions.onToggleTool) {
        this.actions.onToggleTool(target.name);
      } else {
        const enabled = toggleAntigravityTool(target.name);
        this.tools = getAntigravityToolStates();
        this.statusToast = {
          text: enabled ? `✓ Enabled tool ${target.name}` : `○ Disabled tool ${target.name}`,
          tone: enabled ? "success" : "info",
        };
        this.invalidate();
      }
      return;
    }

    if (matchesKey(data, "a")) {
      if (this.actions.onToggleAllTools) {
        this.actions.onToggleAllTools();
      } else {
        const shouldEnableAll = this.tools.some((t) => !t.enabled);
        setAllAntigravityToolsEnabled(shouldEnableAll);
        this.tools = getAntigravityToolStates();
        this.statusToast = {
          text: shouldEnableAll ? "✓ All tools enabled" : "○ All tools disabled",
          tone: shouldEnableAll ? "success" : "info",
        };
        this.invalidate();
      }
    }
  }

  private handleDoctorInput(data: string): void {
    if (matchesKey(data, "r") || this.keybindings.matches(data, "tui.select.confirm")) {
      this.actions.onRefreshDoctor?.();
    }
  }

  private adjustSelectedSetting(action: "confirm" | "inc" | "dec"): void {
    const rows = buildSettingsRows();
    const target = rows[this.selectedSettingIndex];
    if (!target) return;

    const cycle = <T,>(items: readonly T[], current: T, delta: 1 | -1): T => {
      const idx = items.indexOf(current);
      const base = idx >= 0 ? idx : 0;
      return items[(base + delta + items.length) % items.length];
    };

    try {
      if (target.id === "chatRoutingMode") {
        const current = resolveAccountRouting().globalMode;
        const delta: 1 | -1 = action === "dec" ? -1 : 1;
        const next = cycle(ACCOUNT_ROUTING_MODES, current, delta);
        setGlobalAccountRouting(next, { clearOverrides: true });
        const envInfo = activeRoutingEnvVar();
        this.statusToast = envInfo
          ? {
              text: `✓ Saved global=${next} (${envInfo.name} takes precedence until unset)`,
              tone: "warning",
            }
          : {
              text: `✓ Chat routing set to ${next} (overrides cleared)`,
              tone: "success",
            };
      } else if (target.id === "maxStickyHops") {
        const current = resolveMaxStickyHops();
        const next =
          action === "inc"
            ? Math.min(MAX_STICKY_HOPS_MAX, current + 1)
            : action === "dec"
              ? Math.max(MAX_STICKY_HOPS_MIN, current - 1)
              : (current + 1) % (MAX_STICKY_HOPS_MAX + 1);
        setMaxStickyHops(next);
        const envInfo = activeMaxStickyHopsEnvVar();
        this.statusToast = envInfo
          ? {
              text: `✓ Saved maxStickyHops=${next} (${envInfo.name} takes precedence until unset)`,
              tone: "warning",
            }
          : { text: `✓ Chat max account switches set to ${next}`, tone: "success" };
      } else if (target.id === "streamMaxAccountChanges") {
        const current = resolveStreamMaxAccountChanges();
        const next =
          action === "inc"
            ? Math.min(STREAM_MAX_ACCOUNT_CHANGES_MAX, current + 1)
            : action === "dec"
              ? Math.max(STREAM_MAX_ACCOUNT_CHANGES_MIN, current - 1)
              : (current + 1) % (STREAM_MAX_ACCOUNT_CHANGES_MAX + 1);
        setStreamMaxAccountChanges(next);
        const envInfo = activeStreamMaxAccountChangesEnvVar();
        this.statusToast = envInfo
          ? {
              text: `✓ Saved streamMaxAccountChanges=${next} (${envInfo.name} takes precedence until unset)`,
              tone: "warning",
            }
          : { text: `✓ Stream max account changes set to ${next}`, tone: "success" };
      } else if (target.id === "imageAccountRouting") {
        const current = resolveImageSettings().imageAccountRouting;
        const delta: 1 | -1 = action === "dec" ? -1 : 1;
        const next: ImageAccountRoutingMode = cycle(IMAGE_ACCOUNT_ROUTING_MODES, current, delta);
        updateImageSettings({ imageAccountRouting: next });
        this.statusToast = { text: `✓ Image account routing set to ${next}`, tone: "success" };
      } else if (target.id === "imageSwitchOnQuota") {
        const next = !resolveImageSettings().imageSwitchOnQuota;
        updateImageSettings({ imageSwitchOnQuota: next });
        this.statusToast = {
          text: `✓ Image switch on 429 / quota: ${next ? "ON" : "OFF"}`,
          tone: "success",
        };
      } else if (target.id === "imageRetriesPerAccount") {
        const current = resolveImageSettings().imageRetriesPerAccount;
        const next =
          action === "inc"
            ? Math.min(5, current + 1)
            : action === "dec"
              ? Math.max(0, current - 1)
              : (current + 1) % 6;
        updateImageSettings({ imageRetriesPerAccount: next });
        this.statusToast = { text: `✓ Image retries per account set to ${next}`, tone: "success" };
      } else if (target.id === "imageRetryDelayMs") {
        const current = resolveImageSettings().imageRetryDelayMs;
        let next: number;
        if (action === "inc") {
          next = Math.min(30_000, current + 500);
        } else if (action === "dec") {
          next = Math.max(0, current - 500);
        } else {
          const higher = IMAGE_RETRY_DELAY_PRESETS.find((p) => p > current);
          next = higher !== undefined ? higher : IMAGE_RETRY_DELAY_PRESETS[0];
        }
        updateImageSettings({ imageRetryDelayMs: next });
        this.statusToast = { text: `✓ Image retry delay set to ${next}ms`, tone: "success" };
      } else if (target.id === "imageMaxAccountSwitches") {
        const current = resolveImageSettings().imageMaxAccountSwitches;
        let next: number;
        if (action === "inc") {
          next = Math.min(50, current + 1);
        } else if (action === "dec") {
          next = Math.max(0, current - 1);
        } else {
          const higher = IMAGE_MAX_SWITCHES_PRESETS.find((p) => p > current);
          next = higher !== undefined ? higher : IMAGE_MAX_SWITCHES_PRESETS[0];
        }
        updateImageSettings({ imageMaxAccountSwitches: next });
        this.statusToast = {
          text: `✓ Image max account switches set to ${next}`,
          tone: "success",
        };
      } else if (target.id === "imageAllowFallback") {
        const next = !resolveImageSettings().imageAllowFallback;
        updateImageSettings({ imageAllowFallback: next });
        this.statusToast = {
          text: `✓ Image allow model fallback: ${next ? "ON" : "OFF"}`,
          tone: "success",
        };
      } else if (target.id === "imageActiveAccount" && action === "confirm") {
        const currentImageId = loadAccountStore(true).imageActiveAccountId;
        setImageActiveAccount(undefined);
        this.statusToast = currentImageId
          ? { text: "✓ Image account reset to active account", tone: "success" }
          : { text: "Image account already follows active account", tone: "info" };
      }
      this.syncRoutingState(true);
      this.doctorSnapshot = buildDoctorSnapshot();
      this.invalidate();
      this.actions.onSettingsChanged?.();
    } catch (error) {
      this.statusToast = {
        text: `Setting update failed: ${safeDashboardError(error)}`,
        tone: "warning",
      };
      this.invalidate();
    }
  }

  private handleSettingsInput(data: string): void {
    const rows = buildSettingsRows();
    if (rows.length === 0) return;

    if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "k")) {
      this.selectedSettingIndex = (this.selectedSettingIndex - 1 + rows.length) % rows.length;
      this.invalidate();
      return;
    }

    if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "j")) {
      this.selectedSettingIndex = (this.selectedSettingIndex + 1) % rows.length;
      this.invalidate();
      return;
    }

    if (matchesKey(data, "space") || this.keybindings.matches(data, "tui.select.confirm")) {
      this.adjustSelectedSetting("confirm");
      return;
    }

    if (data === "+" || data === "=" || data === "]") {
      this.adjustSelectedSetting("inc");
      return;
    }

    if (data === "-" || data === "[") {
      this.adjustSelectedSetting("dec");
      return;
    }

    if (data === "R" || matchesKey(data, "shift+r")) {
      if (isKeyRepeat(data)) return;
      resetRuntimeSettings();
      this.syncRoutingState(true);
      this.doctorSnapshot = buildDoctorSnapshot();
      this.statusToast = {
        text: "✓ Reset chat and image settings to defaults",
        tone: "success",
      };
      this.invalidate();
      this.actions.onSettingsChanged?.();
    }
  }

  private renderTabBar(): string {
    const th = this.theme;
    const title = th.bold(th.fg("accent", "Antigravity Control Center"));
    const tabPills = DASHBOARD_TABS.map((tab) => {
      const isCurrent = tab.id === this.activeTab;
      if (isCurrent) {
        return th.bold(th.fg("accent", `[${tab.index} ${tab.label}]`));
      }
      return th.fg("dim", ` ${tab.index} ${tab.label} `);
    }).join(" ");
    return `  ${title}    ${tabPills}`;
  }

  private renderFooterHint(): string {
    const th = this.theme;
    if (this.activeTab === "accounts") {
      if (this.routingPicker) {
        return th.fg("dim", "↑↓ Move · Enter Confirm · Esc Cancel");
      }
      return th.fg(
        "dim",
        "↑↓/PgUpDn Move · Enter Switch · m Routing · i ImgAcct · r Refresh · d Unlink · Tab/←→/1-5 Switch tab · Esc Quit",
      );
    }
    if (this.activeTab === "models") {
      return th.fg(
        "dim",
        "↑↓ Move · r/Enter Refresh catalog · a All/Common · Tab/←→/1-5 Switch tab · Esc Quit",
      );
    }
    if (this.activeTab === "tools") {
      return th.fg(
        "dim",
        "↑↓ Move · Space/Enter Toggle · a Select/Deselect all · Tab/←→/1-5 Switch tab · Esc Quit",
      );
    }
    if (this.activeTab === "settings") {
      return th.fg(
        "dim",
        "↑↓ Move · Space/Enter Toggle/Cycle · +/- Adjust · Shift+R Reset defaults · Tab/←→/1-5 Switch tab · Esc Quit",
      );
    }
    return th.fg("dim", "r/Enter Refresh · Tab/←→/1-5 Switch tab · Esc Quit");
  }

  private resolveTerminalRows(): number | undefined {
    const raw = this.terminalRowsOption ?? process.stdout.rows;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
  }

  render(width: number): string[] {
    const currentTermRows = this.resolveTerminalRows();
    if (this.cachedLines && this.cachedWidth === width && this.cachedTermRows === currentTermRows) {
      return this.cachedLines;
    }

    const lines: string[] = [];
    const th = this.theme;
    const colorizer = createThemeColorizer(th);
    const safeWidth = Math.max(0, width);

    const inner = Math.max(0, safeWidth - 2);
    const ruleChars = Math.min(inner, Math.max(10, safeWidth - 4));
    const hr = th.fg("borderMuted", "─".repeat(ruleChars));

    // Header + Tab Bar
    lines.push("");
    lines.push(truncateToWidth(this.renderTabBar(), safeWidth));
    lines.push(truncateToWidth(`  ${hr}`, safeWidth));
    lines.push("");

    // Body per active tab
    let body: string;
    if (this.activeTab === "accounts") {
      const pickerText = this.routingPicker ? this.renderRoutingPicker(colorizer) : "";
      const pickerLineCount = pickerText ? pickerText.split("\n").length + 2 : 0;
      const hasToastLine = this.confirmDeleteIndex === undefined && Boolean(this.statusToast);
      const footerLineCount = 4 + (hasToastLine ? 1 : 0);
      const routingHeaderLines = 2; // Routing line + blank separator
      const windowChromeLines = this.rows.length > 1 ? 4 : 0; // Account X/Y + up/down + list padding
      let maxRows = this.routingPicker ? 4 : DEFAULT_VISIBLE_ACCOUNT_ROWS;
      let showAccountsList = true;
      if (currentTermRows !== undefined) {
        const overhead = 4 + footerLineCount + routingHeaderLines + pickerLineCount + windowChromeLines;
        const available = currentTermRows - overhead;
        if (this.routingPicker && available < 3) {
          showAccountsList = false;
          maxRows = 1;
        } else {
          maxRows = Math.max(1, Math.floor(Math.max(3, available) / 3));
        }
      }
      this.lastAccountsPageSize = Math.max(1, maxRows);

      if (this.rows.length === 0) {
        const routingLine = formatAccountRoutingLine(this.routingSnapshot, colorizer);
        body = pickerText
          ? `${routingLine}\n\n${pickerText}`
          : [
              routingLine,
              "",
              colorizer.dim("No linked Antigravity accounts. Run /login antigravity first."),
            ].join("\n");
      } else if (pickerText) {
        const routingLine = formatAccountRoutingLine(this.routingSnapshot, colorizer);
        if (showAccountsList) {
          const listBody = formatAccountsDashboard(this.rows, {
            selectedIndex: this.selectedIndex,
            maxRows,
            colorizer,
            now: Date.now(),
          });
          body = `${routingLine}\n\n${pickerText}\n\n${listBody}`;
        } else {
          body = `${routingLine}\n\n${pickerText}`;
        }
      } else {
        body = formatAccountsDashboard(this.rows, {
          selectedIndex: this.selectedIndex,
          maxRows,
          colorizer,
          routing: this.routingSnapshot,
          now: Date.now(),
        });
      }
    } else if (this.activeTab === "models") {
      body = formatModelsTab(this.getActiveAccountRow(), {
        showAll: this.showAllModels,
        selectedIndex: this.selectedModelIndex,
        refreshing: this.modelsRefreshing,
        colorizer,
        theme: th,
        now: Date.now(),
      });
    } else if (this.activeTab === "tools") {
      body = formatToolsTab(this.tools, {
        selectedIndex: this.selectedToolIndex,
        colorizer,
        theme: th,
      });
    } else if (this.activeTab === "doctor") {
      body = formatDoctorTab(this.doctorSnapshot, {
        colorizer,
        theme: th,
      });
    } else {
      const hasToastLine = Boolean(this.statusToast);
      const footerLineCount = 4 + (hasToastLine ? 1 : 0);
      const overhead = 4 + footerLineCount + 5; // section headers + optional scroll indicators
      const maxRows =
        currentTermRows !== undefined ? Math.max(1, currentTermRows - overhead) : undefined;
      body = formatSettingsTab({
        selectedIndex: this.selectedSettingIndex,
        maxRows,
        colorizer,
        theme: th,
      });
    }

    for (const line of body.split("\n")) {
      lines.push(truncateToWidth(`  ${line}`, safeWidth));
    }

    // Footer
    lines.push("");
    lines.push(truncateToWidth(`  ${hr}`, safeWidth));
    if (this.activeTab === "accounts" && this.confirmDeleteIndex !== undefined) {
      const target = this.rows[this.confirmDeleteIndex];
      const targetName = target ? target.shortLabel : "this account";
      lines.push(
        truncateToWidth(
          `  ${th.bold(th.fg("warning", `⚠️  Unlink [${targetName}]? Press y to confirm, Esc to cancel`))}`,
          safeWidth,
        ),
      );
    } else {
      if (this.statusToast) {
        const toneColor =
          this.statusToast.tone === "warning"
            ? "warning"
            : this.statusToast.tone === "success"
              ? "success"
              : "accent";
        lines.push(truncateToWidth(`  ${th.fg(toneColor, this.statusToast.text)}`, safeWidth));
      }
      lines.push(truncateToWidth(`  ${this.renderFooterHint()}`, safeWidth));
    }
    lines.push("");

    this.cachedWidth = width;
    this.cachedTermRows = currentTermRows;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedTermRows = undefined;
    this.cachedLines = undefined;
  }
}

export type RunDashboardOptions = {
  initialTab?: DashboardTabId;
  showAllModels?: boolean;
  pi?: ExtensionAPI;
};

async function runInteractiveDashboard(
  ctx: ExtensionCommandContext,
  initialAccess: Awaited<ReturnType<typeof readAccountApiKeys>>,
  initialRows: DashboardAccountRow[],
  initialIndex: number,
  options?: RunDashboardOptions,
): Promise<void> {
  let component: AntigravityDashboardComponent | undefined;
  let closed = false;
  let access = initialAccess;
  let rows = initialRows;
  let requestRender: (() => void) | undefined;
  const sessionNotes: string[] = [];

  const controller = new AbortController();
  let credentialLoad: Promise<void> | undefined;
  const accountJobs = new Map<string, Promise<void>>();
  const loadedAccounts = new Set<string>();
  const loadedModels = new Set<string>();
  const modelJobs = new Map<string, Promise<void>>();

  // Credentials are also lazy: opening tools/doctor must not refresh OAuth tokens.
  const ensureAccess = async (accountIds: string[]) => {
    while (!closed) {
      if (credentialLoad) {
        await credentialLoad;
        continue;
      }
      const missing = accountIds.filter((id) => {
        const account = access.find((a) => a.accountId === id);
        return account && !account.apiKey && !account.error;
      });
      if (missing.length === 0) return;
      credentialLoad = readAccountApiKeys(missing)
        .then((fresh) => {
          for (const account of fresh) {
            const existing = access.find((a) => a.accountId === account.accountId);
            if (existing) Object.assign(existing, account);
          }
        })
        .finally(() => {
          credentialLoad = undefined;
        });
      await credentialLoad;
    }
  };

  const publish = (accountId: string, usage: AccountUsage, modelsOnly = false) => {
    if (closed) return;
    const index = rows.findIndex((r) => r.accountId === accountId);
    if (index < 0) return;
    const previous = rows[index].usage;
    const merged =
      modelsOnly && previous ? { ...previous, ...usage, groups: previous.groups } : usage;
    component?.updateRowUsage(index, merged);
    requestRender?.();
  };

  const refreshAccounts = async (refreshOpts?: { force?: boolean; accountIds?: string[] }) => {
    try {
      let targets: DashboardAccountRow[];
      if (refreshOpts?.accountIds) {
        const requested = new Set(refreshOpts.accountIds);
        targets = rows.filter(
          (r) =>
            requested.has(r.accountId) && (refreshOpts.force || !loadedAccounts.has(r.accountId)),
        );
      } else {
        const activeRow = rows.find((r) => r.active) ?? rows[0];
        targets =
          activeRow && (refreshOpts?.force || !loadedAccounts.has(activeRow.accountId))
            ? [activeRow]
            : [];
      }
      if (targets.length === 0) return;
      if (refreshOpts?.force) {
        for (const target of targets) {
          const entry = access.find((a) => a.accountId === target.accountId);
          if (entry) entry.error = undefined;
        }
      }
      await ensureAccess(targets.map((r) => r.accountId));
      if (closed) return;
      await Promise.all(
        targets.map((row) => {
          const pending = accountJobs.get(row.accountId);
          if (pending) return pending;
          const job = Promise.resolve().then(async () => {
            try {
              const account = access.find((a) => a.accountId === row.accountId);
              if (!account?.apiKey) throw new Error(account?.error || "No credentials");
              const priorError = account.active ? getLastDiagnostics().error : undefined;
              const usage = await runWithDiagnostics(
                () =>
                  fetchAccountUsage(account.apiKey, {
                    signal: controller.signal,
                    onUpdate: (update) => publish(account.accountId, update, true),
                  }),
                { commit: account.active },
              );
              if (account.active && priorError && !getLastDiagnostics().error) {
                setLastError(priorError);
              }
              publish(account.accountId, usage);
              loadedAccounts.add(account.accountId);
              loadedModels.add(account.accountId);
            } catch (error) {
              if (closed) return;
              const index = rows.indexOf(row);
              if (index >= 0) component?.setRowError(index, redactSecrets(String(error)));
            } finally {
              accountJobs.delete(row.accountId);
              if (!closed) requestRender?.();
            }
          });
          accountJobs.set(row.accountId, job);
          return job;
        }),
      );
      if (!closed) component?.updateDoctor(buildDoctorSnapshot(options?.pi));
    } catch (error) {
      if (!closed) {
        component?.setStatus(
          `⚠ Credential read failed: ${redactSecrets(String(error))}`,
          "warning",
        );
        requestRender?.();
      }
    }
  };

  const refreshActiveModels = async (target: DashboardAccountRow) => {
    component?.setModelsRefreshing(true);
    component?.setStatus("⟳ Syncing Antigravity model catalog and quotas…", "info");
    requestRender?.();
    try {
      const existingAccess = access.find((a) => a.accountId === target.accountId);
      if (existingAccess) existingAccess.error = undefined;
      await ensureAccess([target.accountId]);
      if (closed) return;
      const account = access.find((a) => a.accountId === target.accountId);
      if (!account?.apiKey) throw new Error(account?.error || "No credentials");
      // Listing and Pi registry refresh share one catalog probe. Publish each
      // endpoint immediately instead of waiting for slow sandbox responses.
      const priorError = getLastDiagnostics().error;
      const usagePromise = runWithDiagnostics(
        () =>
          fetchAccountModelsUsage(account.apiKey, {
            signal: controller.signal,
            onUpdate: (usage) => publish(account.accountId, usage, true),
          }),
        { commit: true },
      );
      const [usage, catalogRes] = await Promise.all([
        usagePromise,
        refreshModelCatalog(ctx, account.apiKey),
      ]);
      if (closed) return;
      publish(account.accountId, usage, true);
      if (priorError && !getLastDiagnostics().error) {
        setLastError(priorError);
      }
      loadedModels.add(account.accountId);
      component?.updateDoctor(buildDoctorSnapshot(options?.pi));
      component?.setStatus(
        catalogRes.ok
          ? `✓ Catalog and quotas synced (${usage.models.length} model${usage.models.length === 1 ? "" : "s"})`
          : `⚠ Catalog sync warning: ${catalogRes.error}`,
        catalogRes.ok ? "success" : "warning",
      );
    } catch (error) {
      if (!closed) {
        const msg = redactSecrets(String(error));
        const index = rows.indexOf(target);
        if (index >= 0) component?.setRowError(index, msg);
        component?.setStatus(`⚠ Model fetch failed: ${msg}`, "warning");
      }
    } finally {
      if (!closed) {
        component?.setModelsRefreshing(modelJobs.size > 1);
        requestRender?.();
      }
    }
  };

  const refreshModels = () => {
    const target = rows.find((r) => r.active) ?? rows[0];
    if (!target) return Promise.resolve();
    const pending = modelJobs.get(target.accountId);
    if (pending) return pending;
    const job = refreshActiveModels(target).finally(() => {
      modelJobs.delete(target.accountId);
    });
    modelJobs.set(target.accountId, job);
    return job;
  };

  const loadTab = (tab: DashboardTabId) => {
    if (tab === "accounts") void refreshAccounts();
    if (tab === "models") {
      const active = rows.find((r) => r.active) ?? rows[0];
      if (active && !loadedModels.has(active.accountId)) void refreshModels();
    }
  };

  const result = await ctx.ui.custom<DashboardResult>((tui, theme, kb, done) => {
    requestRender = () => {
      if (!closed) tui.requestRender();
    };
    component = new AntigravityDashboardComponent(
      rows,
      initialIndex,
      theme,
      kb,
      (res) => {
        closed = true;
        done(res);
      },
      {
        initialTab: options?.initialTab,
        showAllModels: options?.showAllModels,
        tools: getAntigravityToolStates(),
        doctor: buildDoctorSnapshot(options?.pi),
        actions: {
          onTabChange: loadTab,
          onSwitchAccount: async (target) => {
            try {
              if (target.active) {
                component?.setStatus(`Already on account ${target.shortLabel}`, "info");
                requestRender?.();
                return;
              }
              const switched = await activateAccount(String(target.index));
              rows.forEach((r) => {
                r.active = r.accountId === switched.accountId;
                if (r.accountId === switched.accountId && !loadedAccounts.has(switched.accountId)) {
                  r.loading = true;
                  r.error = undefined;
                }
              });
              access.forEach((a) => {
                a.active = a.accountId === switched.accountId;
              });
              component?.updateRows(rows);
              component?.updateDoctor(buildDoctorSnapshot(options?.pi));
              component?.setStatus(
                `✓ Switched to account ${target.shortLabel} (${switched.email || switched.accountId})`,
                "success",
              );
              sessionNotes.push(
                `Switched to Antigravity account: ${target.shortLabel} (${switched.email || switched.accountId})`,
              );
              requestRender?.();
              if (!loadedAccounts.has(switched.accountId)) {
                void refreshAccounts({ accountIds: [switched.accountId] });
              }
            } catch (error) {
              component?.setStatus(
                `Account switch failed: ${safeDashboardError(error)}`,
                "warning",
              );
              requestRender?.();
            }
          },
          onRemoveAccount: async (target) => {
            try {
              const remaining = await removeAccount(String(target.index));
              const prevAccessById = new Map(access.map((a) => [a.accountId, a]));
              access = listAccounts().map((acc) => ({
                ...acc,
                apiKey: prevAccessById.get(acc.accountId)?.apiKey,
                error: prevAccessById.get(acc.accountId)?.error,
              }));
              loadedAccounts.delete(target.accountId);
              loadedModels.delete(target.accountId);
              const shortLabelMap = deriveUniqueShortLabels(access);
              const routingOverrides = listAccountRoutingOverrides();
              const usageByAccount = new Map(rows.map((r) => [r.accountId, r]));
              rows = access.map((acc, idx) => {
                const prev = usageByAccount.get(acc.accountId);
                return {
                  index: idx + 1,
                  accountId: acc.accountId,
                  email: acc.email,
                  shortLabel: shortLabelMap.get(acc.accountId) || acc.email || acc.accountId,
                  active: acc.active,
                  routingOverride: routingOverrides[acc.accountId],
                  loading: prev
                    ? prev.loading || (acc.active && !loadedAccounts.has(acc.accountId))
                    : false,
                  usage: prev?.usage,
                  error: prev?.error,
                };
              });
              component?.updateRows(rows);
              component?.updateDoctor(buildDoctorSnapshot(options?.pi));
              const nextNote = remaining
                ? ` Active account: ${remaining.email || remaining.accountId}`
                : "";
              component?.setStatus(
                `✓ Unlinked account [${target.shortLabel}].${nextNote}`,
                "success",
              );
              sessionNotes.push(
                `Antigravity account [${target.shortLabel}] unlinked.${remaining ? ` Active account is now ${remaining.email || remaining.accountId}.` : ""}`,
              );
              requestRender?.();
              if (remaining && !loadedAccounts.has(remaining.accountId)) {
                void refreshAccounts({ accountIds: [remaining.accountId] });
              }
            } catch (error) {
              component?.setStatus(
                `Account removal failed: ${safeDashboardError(error)}`,
                "warning",
              );
              requestRender?.();
            }
          },
          onRefreshAccounts: async (target) => {
            const row = target ?? rows.find((r) => r.active) ?? rows[0];
            if (!row) return;
            row.loading = true;
            row.error = undefined;
            component?.updateRows(rows);
            component?.setStatus(`⟳ Refreshing quota for ${row.shortLabel}…`, "info");
            requestRender?.();
            await refreshAccounts({ force: true, accountIds: [row.accountId] });
          },
          onRefreshModels: async () => {
            await refreshModels();
          },
          onToggleTool: (toolName) => {
            const enabled = toggleAntigravityTool(toolName, options?.pi);
            component?.updateTools(getAntigravityToolStates());
            component?.updateDoctor(buildDoctorSnapshot(options?.pi));
            component?.setStatus(
              enabled
                ? `✓ Enabled tool ${toolName} (active in this session)`
                : `○ Disabled tool ${toolName} (removed from this session)`,
              enabled ? "success" : "info",
            );
            requestRender?.();
          },
          onToggleAllTools: () => {
            const current = getAntigravityToolStates();
            const shouldEnableAll = current.some((t) => !t.enabled);
            setAllAntigravityToolsEnabled(shouldEnableAll, options?.pi);
            component?.updateTools(getAntigravityToolStates());
            component?.updateDoctor(buildDoctorSnapshot(options?.pi));
            component?.setStatus(
              shouldEnableAll
                ? `✓ All ${current.length} tools enabled (active in this session)`
                : "○ All Antigravity tools disabled (model chat only)",
              shouldEnableAll ? "success" : "info",
            );
            requestRender?.();
          },
          onRefreshDoctor: () => {
            component?.updateDoctor(buildDoctorSnapshot(options?.pi));
            component?.setStatus("✓ Doctor refreshed", "success");
            requestRender?.();
          },
          onRoutingChanged: () => {
            component?.updateDoctor(buildDoctorSnapshot(options?.pi));
            requestRender?.();
          },
          onSettingsChanged: () => {
            component?.updateDoctor(buildDoctorSnapshot(options?.pi));
            requestRender?.();
          },
        },
      },
    );

    loadTab(options?.initialTab ?? "accounts");

    return component;
  });
  closed = true;
  controller.abort();

  if (sessionNotes.length > 0) {
    emitCommandOutput(ctx, sessionNotes[sessionNotes.length - 1]);
    return;
  }

  if (!result || result.action === "close") return;

  if (result.action === "switch") {
    if (result.target.active) {
      emitCommandOutput(ctx, `Already on account ${result.target.shortLabel}`);
      return;
    }
    const switched = await activateAccount(String(result.target.index));
    emitCommandOutput(
      ctx,
      `Switched to Antigravity account: ${result.target.shortLabel} (${switched.email || switched.accountId})`,
    );
    return;
  }

  const remaining = await removeAccount(String(result.target.index));
  const next = remaining ? ` Active account is now ${remaining.email || remaining.accountId}.` : "";
  emitCommandOutput(ctx, `Antigravity account [${result.target.shortLabel}] unlinked.${next}`);
}

async function runHeadlessDashboard(
  ctx: ExtensionCommandContext,
  access: AccountAccess[],
  rows: DashboardAccountRow[],
): Promise<void> {
  const activeAccount = access.find((acc) => acc.active) ?? access[0];
  const probeTargets = access
    .map((account, index) => ({ account, index }))
    .filter(
      ({ account }) =>
        (activeAccount && account.accountId === activeAccount.accountId) || Boolean(account.apiKey),
    );

  // RPC can forward select(), but not custom() terminal components.
  if (ctx.hasUI) {
    ctx.ui.notify(
      `Fetching usage for ${probeTargets.length} account${probeTargets.length === 1 ? "" : "s"}…`,
      "info",
    );
  }
  await Promise.all(
    probeTargets.map(async ({ account, index }) => {
      if (!account.apiKey) {
        rows[index].loading = false;
        rows[index].error = redactSecrets(account.error || "No credentials");
        return;
      }
      try {
        const priorError = account.active ? getLastDiagnostics().error : undefined;
        const usage = await runWithDiagnostics(() => fetchAccountUsage(account.apiKey), {
          commit: account.active,
        });
        if (account.active && priorError && !getLastDiagnostics().error) {
          setLastError(priorError);
        }
        rows[index].loading = false;
        rows[index].usage = usage;
      } catch (error) {
        const msg = redactSecrets(error instanceof Error ? error.message : String(error));
        rows[index].loading = false;
        rows[index].error = msg;
      }
    }),
  );

  const activeId = (rows.find((r) => r.active) ?? rows[0])?.accountId;
  const dashboardOutput = formatAccountsDashboard(rows, {
    routing: resolveAccountRouting(activeId),
    now: Date.now(),
  });
  const hint = "Open the interactive control center in TUI: /antigravity";
  emitCommandOutput(ctx, `Antigravity accounts\n\n${dashboardOutput}\n\n${hint}`);

  if (!ctx.hasUI || rows.length === 0 || typeof ctx.ui.select !== "function") return;
  const switchChoices =
    rows.length >= 2
      ? rows.map((row) => ({
          row,
          label: `${row.active ? "* " : ""}${row.index}. ${row.shortLabel}`,
        }))
      : [];
  const configureActionLabel = "Configure routing mode";
  const selected = await ctx.ui.select(
    rows.length >= 2 ? "Switch Antigravity account" : "Antigravity account action",
    [...switchChoices.map((choice) => choice.label), configureActionLabel],
  );
  if (!selected) return;
  if (selected === configureActionLabel) {
    const scopeChoices: Array<
      | { scope: "global"; label: string }
      | { scope: "account"; row: DashboardAccountRow; label: string }
    > = [
      { scope: "global", label: "All accounts (global, clears overrides)" },
      ...rows.map((row) => ({
        scope: "account" as const,
        row,
        label: `${row.index}. ${row.shortLabel}${row.routingOverride ? ` [${row.routingOverride}]` : ""}`,
      })),
    ];
    const pickedScopeLabel = await ctx.ui.select(
      "Select routing scope",
      scopeChoices.map((c) => c.label),
    );
    const pickedScope = scopeChoices.find((c) => c.label === pickedScopeLabel);
    if (!pickedScope) return;

    const targetAccountId = pickedScope.scope === "account" ? pickedScope.row.accountId : undefined;
    const resolved = resolveAccountRouting(targetAccountId);
    const hasOverride =
      pickedScope.scope === "account" &&
      Boolean(resolved.accountOverride ?? pickedScope.row.routingOverride);
    const modeOptions: Array<{ label: string; mode?: AccountRoutingMode }> = [
      ...ACCOUNT_ROUTING_MODES.map((mode) => ({ label: mode, mode })),
      ...(hasOverride
        ? [{ label: `Inherit global (${resolved.globalMode})`, mode: undefined }]
        : []),
    ];
    const pickedModeLabel = await ctx.ui.select(
      pickedScope.scope === "global"
        ? "Select global routing mode"
        : `Select routing mode for ${pickedScope.row.shortLabel}`,
      modeOptions.map((o) => o.label),
    );
    const pickedMode = modeOptions.find((o) => o.label === pickedModeLabel);
    if (!pickedMode) return;

    const outcome = applyRoutingSelection(
      pickedScope.scope === "global"
        ? { scope: "global", mode: pickedMode.mode! }
        : {
            scope: "account",
            accountId: pickedScope.row.accountId,
            label: pickedScope.row.shortLabel,
            mode: pickedMode.mode,
          },
    );
    emitCommandOutput(
      ctx,
      outcome.text.replace(/^✓\s*/, ""),
      outcome.tone === "warning" ? "warning" : "info",
    );
    return;
  }
  const chosen = switchChoices.find((choice) => choice.label === selected)?.row;
  if (!chosen || chosen.active) return;
  const account = await activateAccount(String(chosen.index));
  emitCommandOutput(ctx, `Switched to ${account.email || account.accountId}`);
}

const NO_CREDENTIALS = "No Antigravity credentials. Run /login antigravity first.";

export async function runAccountsDashboard(
  ctx: ExtensionCommandContext,
  options?: RunDashboardOptions,
): Promise<void> {
  const interactive = ctx.hasUI && ctx.mode === "tui";
  const summaries = listAccounts();
  if (!interactive && summaries.length === 0) {
    emitCommandOutput(ctx, NO_CREDENTIALS, "warning");
    return;
  }

  const activeId = (summaries.find((a) => a.active) ?? summaries[0])?.accountId;
  let access: AccountAccess[];
  if (interactive) {
    access = summaries;
  } else {
    const activeAccess = await readAccountApiKeys();
    const byId = new Map(activeAccess.map((entry) => [entry.accountId, entry]));
    access = summaries.map((acc) => ({
      ...acc,
      ...byId.get(acc.accountId),
    }));
  }

  const shortLabelMap = deriveUniqueShortLabels(access);
  const routingOverrides = listAccountRoutingOverrides();
  const rows: DashboardAccountRow[] = access.map((acc, index) => ({
    index: index + 1,
    accountId: acc.accountId,
    email: acc.email,
    shortLabel: shortLabelMap.get(acc.accountId) || acc.email || acc.accountId,
    active: acc.active,
    routingOverride: routingOverrides[acc.accountId],
    loading: acc.accountId === activeId,
  }));

  const activeIndex = rows.findIndex((r) => r.active);
  const initialIndex = activeIndex >= 0 ? activeIndex : 0;

  if (interactive) {
    await runInteractiveDashboard(ctx, access, rows, initialIndex, options);
    return;
  }

  await runHeadlessDashboard(ctx, access, rows);
}
