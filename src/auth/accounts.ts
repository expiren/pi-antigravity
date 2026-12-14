import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import type { OAuthCredentials } from "@earendil-works/pi-ai";
import {
  defaultProjectId,
  getCachedLoadCodeAssistDetails,
  isSyntheticProjectId,
  loadCodeAssistDetails,
  onLoadCodeAssistReconciled,
  type LoadCodeAssistDetails,
} from "../client/client.js";
import {
  loadAntigravitySettings,
  parseAccountRoutingOverrides,
  resolveMaxStickyHops,
  updateAntigravitySettings,
} from "../settings.js";
import type { AntigravityApiKey, AntigravityOAuthCredentials } from "../types/types.js";
import { antigravityEnv } from "../utils/util.js";
import { OAuthRefreshError, getApiKey, refreshAntigravityToken } from "./oauth.js";

const AUTH_FILE = "auth.json";
const REFRESH_SKEW_MS = 5 * 60 * 1000;

export type StoredAccount = AntigravityOAuthCredentials & {
  accountId: string;
  addedAt: number;
  lastUsedAt: number;
};

export type StickyTarget = "global" | "image";

export type AccountsFile = {
  version: 1;
  activeAccountId?: string;
  imageActiveAccountId?: string;
  accounts: Record<string, StoredAccount>;
};

export type AccountSummary = {
  accountId: string;
  email?: string;
  active: boolean;
  lastUsedAt: number;
};

/** Credential material for a quota read. Does not imply the account is active. */
export type AccountAccess = {
  accountId: string;
  email?: string;
  active: boolean;
  apiKey?: string;
  error?: string;
};

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || getAgentDir();
}

export function authPath(): string {
  return join(agentDir(), AUTH_FILE);
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function writePrivateJson(path: string, value: unknown): void {
  const tempPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, path);
  chmodSync(path, 0o600);
}

function emptyStore(): AccountsFile {
  return { version: 1, accounts: {} };
}

function isStoredAccount(value: unknown): value is StoredAccount {
  if (!value || typeof value !== "object") return false;
  const account = value as Partial<StoredAccount>;
  return typeof account.refresh === "string" && account.refresh.length > 0;
}

function normalizeStore(value: Record<string, unknown> | undefined): AccountsFile {
  if (!value || value.version !== 1 || !value.accounts || typeof value.accounts !== "object") {
    return emptyStore();
  }
  const accounts: Record<string, StoredAccount> = {};
  for (const [key, raw] of Object.entries(value.accounts as Record<string, unknown>)) {
    if (!isStoredAccount(raw)) continue;
    const accountId =
      typeof raw.accountId === "string" && raw.accountId.trim() ? raw.accountId : key;
    accounts[accountId] = { ...raw, accountId };
  }
  const activeAccountId =
    typeof value.activeAccountId === "string"
      ? value.activeAccountId
      : typeof value.activeEmail === "string"
        ? value.activeEmail
        : undefined;
  const imageActiveAccountId =
    typeof value.imageActiveAccountId === "string" ? value.imageActiveAccountId.trim() : undefined;
  return {
    version: 1,
    activeAccountId: activeAccountId && accounts[activeAccountId] ? activeAccountId : undefined,
    ...(imageActiveAccountId && accounts[imageActiveAccountId] ? { imageActiveAccountId } : {}),
    accounts,
  };
}

export function loadAccountStore(strict = false): AccountsFile {
  const raw = loadAntigravitySettings();
  if (
    strict &&
    raw.accounts !== undefined &&
    Object.values(raw.accounts as Record<string, unknown>).some(
      (account) => !isStoredAccount(account),
    )
  ) {
    throw new Error(
      "Antigravity account store is unreadable; refusing credential selection or rewrite.",
    );
  }
  return normalizeStore(raw);
}

function saveAccountStore(store: AccountsFile): void {
  updateAntigravitySettings({
    ...store,
    imageActiveAccountId: store.imageActiveAccountId,
  });
}

function accountIdFor(credentials: OAuthCredentials): string {
  const email = (credentials as AntigravityOAuthCredentials).email?.trim().toLowerCase();
  if (email) return email;
  return `account-${createHash("sha256").update(credentials.refresh).digest("hex").slice(0, 16)}`;
}

function cacheKey(accountId: string): string {
  return `${agentDir()}\0${accountId}`;
}

type SessionAccountDetails = {
  token?: string;
  projectId?: string;
  enabledCreditTypes?: string[];
};

const sessionAccountCache = new Map<string, SessionAccountDetails>();
const sessionBootstrapped = new Set<string>();
const inFlightBootstraps = new Map<string, Promise<string | undefined>>();

export function clearAccountSessionCache(): void {
  sessionAccountCache.clear();
  sessionBootstrapped.clear();
  inFlightBootstraps.clear();
}

function sanitizeStoredProjectId(
  projectId: string | undefined,
  email?: string,
): string | undefined {
  const trimmed = projectId?.trim();
  if (!trimmed) return undefined;
  if (isSyntheticProjectId(trimmed, email)) return undefined;
  return trimmed;
}

function sanitizeCreditTypes(credits: unknown): string[] | undefined {
  if (!Array.isArray(credits)) return undefined;
  const filtered = credits.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );
  return filtered.length > 0 ? filtered : undefined;
}

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, idx) => value === b[idx]);
}

function accountFromCredentials(
  credentials: AntigravityOAuthCredentials,
  existing?: StoredAccount,
): StoredAccount {
  const now = Date.now();
  const email = credentials.email ?? existing?.email;
  const nextProject =
    sanitizeStoredProjectId(credentials.projectId, email) ??
    sanitizeStoredProjectId(existing?.projectId, email);
  const nextCredits =
    sanitizeCreditTypes(credentials.enabledCreditTypes) ??
    sanitizeCreditTypes(existing?.enabledCreditTypes);
  const result: StoredAccount = {
    ...credentials,
    accountId: existing?.accountId || accountIdFor(credentials),
    addedAt: existing?.addedAt || now,
    lastUsedAt: now,
  };
  if (nextProject) {
    result.projectId = nextProject;
  } else {
    delete result.projectId;
  }
  if (nextCredits) {
    result.enabledCreditTypes = nextCredits;
  } else {
    delete result.enabledCreditTypes;
  }
  return result;
}

function sortedAccounts(store: AccountsFile): StoredAccount[] {
  return Object.values(store.accounts).sort((a, b) => {
    if (a.addedAt !== b.addedAt) return a.addedAt - b.addedAt;
    return a.accountId.localeCompare(b.accountId);
  });
}

function findAccount(
  store: AccountsFile,
  credentials: OAuthCredentials,
): StoredAccount | undefined {
  const email = (credentials as AntigravityOAuthCredentials).email?.trim().toLowerCase();
  return Object.values(store.accounts).find(
    (account) =>
      account.refresh === credentials.refresh ||
      (email !== undefined && account.email?.trim().toLowerCase() === email),
  );
}

function findAccountId(store: AccountsFile, selector: string): string | undefined {
  const normalized = selector.trim().toLowerCase();
  if (!normalized) return undefined;
  const entries = sortedAccounts(store);
  if (/^\d+$/.test(normalized)) {
    const index = Number.parseInt(normalized, 10);
    if (index >= 1 && index <= entries.length) return entries[index - 1]?.accountId;
    return undefined;
  }
  return entries.find(
    (account) =>
      account.accountId.toLowerCase() === normalized ||
      account.email?.trim().toLowerCase() === normalized,
  )?.accountId;
}

function readAuthFile(): Record<string, unknown> {
  const path = authPath();
  if (!existsSync(path)) return {};
  const parsed = readJsonObject(path);
  if (!parsed) {
    throw new Error("Refusing to overwrite unreadable Pi auth.json");
  }
  return parsed;
}

export function writeActiveCredential(account: StoredAccount | undefined): void {
  const auth = readAuthFile();
  if (account) {
    const realProject = sanitizeStoredProjectId(account.projectId, account.email);
    auth.antigravity = {
      type: "oauth",
      email: account.email,
      access: account.access,
      refresh: account.refresh,
      expires: account.expires,
      ...(realProject ? { projectId: realProject } : {}),
    };
  } else {
    delete auth.antigravity;
  }
  writePrivateJson(authPath(), auth);
}

function hasStoredAntigravityAuth(): boolean {
  const current = readJsonObject(authPath())?.antigravity;
  return Boolean(current && typeof current === "object");
}

function currentAuthCredentials(): AntigravityOAuthCredentials | undefined {
  const current = readJsonObject(authPath())?.antigravity;
  if (!current || typeof current !== "object") return undefined;
  const record = current as Record<string, unknown>;
  if (typeof record.refresh !== "string" || !record.refresh) return undefined;
  return {
    access: typeof record.access === "string" ? record.access : "",
    refresh: record.refresh,
    expires: typeof record.expires === "number" ? record.expires : 0,
    projectId: typeof record.projectId === "string" ? record.projectId : undefined,
    email: typeof record.email === "string" ? record.email : undefined,
  };
}

export function syncCurrentAuth(): void {
  const credentials = currentAuthCredentials();
  if (!credentials) return;
  const store = loadAccountStore();
  const existing = findAccount(store, credentials);
  const account = accountFromCredentials(credentials, existing);
  store.accounts[account.accountId] = account;
  store.activeAccountId = account.accountId;
  saveAccountStore(store);
}

export function rememberAccount(credentials: AntigravityOAuthCredentials): StoredAccount {
  syncCurrentAuth();
  const store = loadAccountStore();
  const existing = findAccount(store, credentials);
  const account = accountFromCredentials(credentials, existing);
  store.accounts[account.accountId] = account;
  store.activeAccountId = account.accountId;
  saveAccountStore(store);
  return account;
}

export function updateRememberedAccount(
  previous: OAuthCredentials,
  credentials: AntigravityOAuthCredentials,
): void {
  const store = loadAccountStore();
  const existing = findAccount(store, previous);
  if (!existing) return;
  const account = accountFromCredentials(credentials, existing);
  delete store.accounts[existing.accountId];
  store.accounts[account.accountId] = account;
  if (store.activeAccountId === existing.accountId) {
    store.activeAccountId = account.accountId;
  }
  if (store.imageActiveAccountId === existing.accountId) {
    store.imageActiveAccountId = account.accountId;
  }
  saveAccountStore(store);
}

export function listAccounts(): AccountSummary[] {
  syncCurrentAuth();
  const store = loadAccountStore();
  return sortedAccounts(store).map((account) => ({
    accountId: account.accountId,
    email: account.email,
    active: account.accountId === store.activeAccountId,
    lastUsedAt: account.lastUsedAt,
  }));
}

async function ensureFresh(account: StoredAccount): Promise<StoredAccount> {
  if (account.access && account.expires > Date.now() + REFRESH_SKEW_MS) return account;
  return accountFromCredentials(await refreshAntigravityToken(account), account);
}

/** Model-aware selection does not activate accounts or rewrite auth on health-only changes. */
export async function getAccountApiKey(accountId: string): Promise<AntigravityApiKey> {
  const existing = loadAccountStore(true).accounts[accountId];
  if (!existing) throw new Error("Selected Antigravity account was removed; retry the request.");
  const fresh = await ensureFresh(existing);
  if (fresh !== existing) {
    updateRememberedAccount(existing, fresh);
    if (loadAccountStore(true).activeAccountId === accountId) writeActiveCredential(fresh);
  }
  return apiKeyFor(fresh);
}

export function apiKeyFor(account: StoredAccount): AntigravityApiKey {
  const email = account.email?.trim();
  const envProject = antigravityEnv("PROJECT_ID")?.trim();
  const tokenCached = account.access ? getCachedLoadCodeAssistDetails(account.access) : undefined;
  const sessionEntry = sessionAccountCache.get(cacheKey(account.accountId));
  const storedProject = sanitizeStoredProjectId(account.projectId, email);
  const resolvedRealProject =
    envProject || tokenCached?.projectId || sessionEntry?.projectId || storedProject;
  const enabledCreditTypes =
    sanitizeCreditTypes(tokenCached?.enabledCreditTypes) ??
    sanitizeCreditTypes(sessionEntry?.enabledCreditTypes) ??
    sanitizeCreditTypes(account.enabledCreditTypes);
  return {
    token: account.access,
    projectId: resolvedRealProject || defaultProjectId(email || "antigravity-default"),
    ...(resolvedRealProject ? {} : { projectIdIsFallback: true }),
    ...(enabledCreditTypes && enabledCreditTypes.length > 0 ? { enabledCreditTypes } : {}),
  };
}

function cacheAccountSessionDetails(
  account: StoredAccount,
  details: LoadCodeAssistDetails,
): string | undefined {
  const key = cacheKey(account.accountId);
  const prev = sessionAccountCache.get(key);
  const serverProject = sanitizeStoredProjectId(details.projectId, account.email);
  const nextProject = serverProject ?? prev?.projectId;
  const nextCredits = sanitizeCreditTypes(details.enabledCreditTypes) ?? prev?.enabledCreditTypes;
  if (nextProject || nextCredits) {
    sessionAccountCache.set(key, {
      token: account.access,
      projectId: nextProject,
      enabledCreditTypes: nextCredits,
    });
  }
  return serverProject;
}

function reconcileLoadedAccountDetails(token: string, details: LoadCodeAssistDetails): void {
  if (antigravityEnv("PROJECT_ID")?.trim()) return;
  let store: AccountsFile;
  try {
    store = loadAccountStore();
  } catch {
    return;
  }
  let dirty = false;
  let activeUpdated: StoredAccount | undefined;
  for (const account of Object.values(store.accounts)) {
    if (account.access !== token) continue;
    const serverProject = cacheAccountSessionDetails(account, details);
    const storedProject = sanitizeStoredProjectId(account.projectId, account.email);
    const nextProject = serverProject ?? storedProject;
    const nextCredits =
      sanitizeCreditTypes(details.enabledCreditTypes) ??
      sanitizeCreditTypes(account.enabledCreditTypes);
    const projectChanged =
      nextProject !== account.projectId ||
      (account.projectId !== undefined && nextProject === undefined);
    const creditsChanged = !sameStringArray(account.enabledCreditTypes, nextCredits);
    if (!projectChanged && !creditsChanged) continue;
    const updated: StoredAccount = { ...account };
    if (nextProject) updated.projectId = nextProject;
    else delete updated.projectId;
    if (nextCredits) updated.enabledCreditTypes = nextCredits;
    else delete updated.enabledCreditTypes;
    store.accounts[account.accountId] = updated;
    dirty = true;
    if (store.activeAccountId === account.accountId) activeUpdated = updated;
  }
  if (!dirty) return;
  saveAccountStore(store);
  if (activeUpdated && hasStoredAntigravityAuth()) {
    writeActiveCredential(activeUpdated);
  }
}

onLoadCodeAssistReconciled(reconcileLoadedAccountDetails);

/**
 * Bootstrap server `cloudaicompanionProject` and credit metadata once per account
 * per session, persisting changes when `loadCodeAssist` returns a real project id.
 */
export async function bootstrapAccountProject(accountId?: string): Promise<string | undefined> {
  const envOverride = antigravityEnv("PROJECT_ID")?.trim();
  if (envOverride) return envOverride;
  let store: AccountsFile;
  try {
    store = loadAccountStore();
    if (!Object.keys(store.accounts).length && currentAuthCredentials()) {
      syncCurrentAuth();
      store = loadAccountStore();
    }
  } catch {
    return undefined;
  }
  const target = accountId
    ? store.accounts[accountId]
    : ((store.activeAccountId ? store.accounts[store.activeAccountId] : undefined) ??
      sortedAccounts(store)[0]);
  if (!target) return undefined;

  const acctKey = cacheKey(target.accountId);
  const bootKey = `${acctKey}\0${target.access}`;
  const existingSession = sessionAccountCache.get(acctKey);
  if (sessionBootstrapped.has(bootKey)) {
    return existingSession?.projectId ?? sanitizeStoredProjectId(target.projectId, target.email);
  }

  const pending = inFlightBootstraps.get(acctKey);
  if (pending) return pending;

  const execute = async (): Promise<string | undefined> => {
    try {
      const fresh = await ensureFresh(target);
      if (fresh !== target) {
        updateRememberedAccount(target, fresh);
        if (loadAccountStore().activeAccountId === target.accountId && hasStoredAntigravityAuth()) {
          writeActiveCredential(fresh);
        }
        const refreshedProject = sanitizeStoredProjectId(fresh.projectId, fresh.email);
        cacheAccountSessionDetails(fresh, {
          projectId: refreshedProject,
          enabledCreditTypes: fresh.enabledCreditTypes,
        });
        sessionBootstrapped.add(bootKey);
        sessionBootstrapped.add(`${acctKey}\0${fresh.access}`);
        return refreshedProject;
      }
      const assist = await loadCodeAssistDetails(target.access);
      sessionBootstrapped.add(bootKey);
      return (
        sanitizeStoredProjectId(assist.projectId, target.email) ??
        sanitizeStoredProjectId(target.projectId, target.email)
      );
    } catch {
      return sanitizeStoredProjectId(target.projectId, target.email);
    }
  };
  const run = execute().finally(() => {
    if (inFlightBootstraps.get(acctKey) === run) {
      inFlightBootstraps.delete(acctKey);
    }
  });
  inFlightBootstraps.set(acctKey, run);
  return run;
}

/** Reconcile the active account's `projectId` at session startup when unset by env. */
export async function bootstrapSessionProjects(): Promise<void> {
  await bootstrapAccountProject();
}

/** Await any in-flight startup bootstrap so turn 1 uses the reconciled project id. */
export async function waitForPendingBootstrap(): Promise<void> {
  if (inFlightBootstraps.size === 0) return;
  await Promise.allSettled([...inFlightBootstraps.values()]);
}

export async function getActiveApiKey(): Promise<AntigravityApiKey> {
  syncCurrentAuth();
  const store = loadAccountStore();
  const activeId = store.activeAccountId;
  const active = activeId ? store.accounts[activeId] : undefined;
  if (active) {
    const fresh = await ensureFresh(active);
    if (fresh !== active) {
      store.accounts[fresh.accountId] = fresh;
      saveAccountStore(store);
      writeActiveCredential(fresh);
    }
    return apiKeyFor(fresh);
  }
  const fallback = sortedAccounts(store)[0];
  if (fallback) {
    const fresh = await ensureFresh(fallback);
    store.accounts[fresh.accountId] = fresh;
    store.activeAccountId = fresh.accountId;
    saveAccountStore(store);
    writeActiveCredential(fresh);
    return apiKeyFor(fresh);
  }
  throw new Error("No Antigravity OAuth credentials found. Run /login antigravity.");
}

export type ReadAccountApiKeysOptions = {
  includeAll?: boolean;
};

/**
 * Refresh the active account (or explicitly requested accounts) enough to read
 * quota, without changing the active account.
 * Defaults to active-account-only unless explicit `accountIds` or `includeAll: true`
 * is passed so storing many accounts never triggers background refresh bursts.
 * A rotated refresh token is persisted; `lastUsedAt` and `auth.json` stay put unless the
 * already-active access token itself had to be refreshed.
 */
export async function readAccountApiKeys(
  accountIds?: readonly string[],
  options?: ReadAccountApiKeysOptions,
): Promise<AccountAccess[]> {
  syncCurrentAuth();
  const store = loadAccountStore();
  const activeId = store.activeAccountId;
  const activeBefore = activeId ? store.accounts[activeId] : undefined;
  let dirty = false;
  const rows: AccountAccess[] = [];

  const allAccounts = sortedAccounts(store);
  let targets: StoredAccount[];
  if (accountIds !== undefined) {
    const requested = new Set(accountIds);
    targets = allAccounts.filter((account) => requested.has(account.accountId));
  } else if (options?.includeAll) {
    targets = allAccounts;
  } else {
    const activeAccount = (activeId ? store.accounts[activeId] : undefined) ?? allAccounts[0];
    targets = activeAccount ? [activeAccount] : [];
  }

  for (const existing of targets) {
    const active = existing.accountId === activeId;
    try {
      const fresh = await ensureFresh(existing);
      const account = fresh === existing ? existing : { ...fresh, lastUsedAt: existing.lastUsedAt };
      if (account !== existing) {
        store.accounts[account.accountId] = account;
        dirty = true;
      }
      rows.push({
        accountId: account.accountId,
        email: account.email,
        active,
        apiKey: getApiKey(account),
      });
    } catch (error) {
      rows.push({
        accountId: existing.accountId,
        email: existing.email,
        active,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (dirty) saveAccountStore(store);
  const activeAfter = activeId ? store.accounts[activeId] : undefined;
  if (
    activeBefore &&
    activeAfter &&
    (activeBefore.access !== activeAfter.access ||
      activeBefore.refresh !== activeAfter.refresh ||
      activeBefore.expires !== activeAfter.expires ||
      activeBefore.projectId !== activeAfter.projectId)
  ) {
    writeActiveCredential(activeAfter);
  }
  return rows;
}

export async function activateAccount(selector: string): Promise<StoredAccount> {
  syncCurrentAuth();
  const store = loadAccountStore();
  const accountId = findAccountId(store, selector);
  if (!accountId) throw new Error(`Antigravity account not found: ${selector}`);
  const existing = store.accounts[accountId];
  if (!existing) throw new Error(`Antigravity account not found: ${selector}`);
  const account = await ensureFresh(existing);
  account.lastUsedAt = Date.now();
  store.accounts[account.accountId] = account;
  store.activeAccountId = account.accountId;
  saveAccountStore(store);
  writeActiveCredential(account);
  return account;
}

export function setImageActiveAccount(selector?: string): string | undefined {
  const store = loadAccountStore(true);
  const trimmed = selector?.trim();
  if (!trimmed) {
    store.imageActiveAccountId = undefined;
    saveAccountStore(store);
    return undefined;
  }
  const accountId = findAccountId(store, trimmed) ?? (store.accounts[trimmed] ? trimmed : undefined);
  if (!accountId || !store.accounts[accountId]) {
    throw new Error(`Antigravity account not found: ${selector}`);
  }
  store.imageActiveAccountId = accountId === store.activeAccountId ? undefined : accountId;
  saveAccountStore(store);
  return store.imageActiveAccountId;
}

export async function removeAccount(selector: string): Promise<StoredAccount | undefined> {
  syncCurrentAuth();
  const store = loadAccountStore();
  const accountId = findAccountId(store, selector);
  if (!accountId) throw new Error(`Antigravity account not found: ${selector}`);
  const overrides = parseAccountRoutingOverrides(loadAntigravitySettings().accountRoutingOverrides);
  const hadOverride = accountId in overrides;
  if (hadOverride) {
    delete overrides[accountId];
  }
  delete store.accounts[accountId];
  let next: StoredAccount | undefined;
  if (store.activeAccountId === accountId) {
    next = sortedAccounts(store).sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
    if (next) {
      next = await ensureFresh(next);
      next.lastUsedAt = Date.now();
      store.accounts[next.accountId] = next;
    }
    store.activeAccountId = next?.accountId;
    writeActiveCredential(next);
  }
  if (store.imageActiveAccountId === accountId) {
    store.imageActiveAccountId = undefined;
  }
  if (hadOverride) {
    updateAntigravitySettings({
      ...store,
      imageActiveAccountId: store.imageActiveAccountId,
      accountRoutingOverrides: Object.keys(overrides).length > 0 ? overrides : undefined,
    });
  } else {
    saveAccountStore(store);
  }
  return next;
}

/**
 * Switch to the next stored account that has not already been tried in this request.
 * Used when Antigravity returns a hard quota wall (HTTP 429).
 */
export async function failoverToNextAccount(
  triedAccessTokens: ReadonlySet<string>,
): Promise<AntigravityApiKey | undefined> {
  syncCurrentAuth();
  const store = loadAccountStore();
  const candidates = sortedAccounts(store).filter(
    (account) => !triedAccessTokens.has(account.access),
  );
  for (const candidate of candidates) {
    try {
      const account = await ensureFresh(candidate);
      if (!account.access || triedAccessTokens.has(account.access)) continue;
      account.lastUsedAt = Date.now();
      store.accounts[account.accountId] = account;
      store.activeAccountId = account.accountId;
      saveAccountStore(store);
      writeActiveCredential(account);
      return apiKeyFor(account);
    } catch {
      // Skip accounts whose refresh token is no longer valid.
    }
  }
  return undefined;
}

export type RolloverResult = {
  account: StoredAccount;
  apiKey: AntigravityApiKey;
  hopsUsed: number;
};

export type RolloverOptions = {
  stickyTarget?: StickyTarget;
  selectCandidate?: (
    accounts: readonly StoredAccount[],
    activeAccountId: string | undefined,
    excludedIds: ReadonlySet<string>,
    excludedTokens: ReadonlySet<string>,
  ) => StoredAccount | undefined;
  onCandidateRefreshError?: (account: StoredAccount, error: unknown) => void;
  excludedAccountIds?: ReadonlySet<string>;
  excludedTokens?: ReadonlySet<string>;
  maxHops?: number;
};

const inFlightRollovers = new Map<string, Promise<RolloverResult | undefined>>();

/**
 * Coalesced, race-safe sequential rollover from `fromAccountId` to the next healthy
 * account. Concurrent callers for the same source account share one rollover attempt,
 * and if a sibling already advanced the target account pointer, adopters use it without switching twice.
 */
export async function rolloverActiveAccountDetails(
  fromAccountId: string,
  options?: RolloverOptions,
): Promise<RolloverResult | undefined> {
  const stickyTarget: StickyTarget = options?.stickyTarget ?? "global";
  const key = `${stickyTarget}:${cacheKey(fromAccountId)}`;
  const existingFlight = inFlightRollovers.get(key);
  if (existingFlight) return existingFlight;

  const targetAccountId = (store: AccountsFile): string | undefined =>
    stickyTarget === "image" ? (store.imageActiveAccountId ?? store.activeAccountId) : store.activeAccountId;

  const execute = async (): Promise<RolloverResult | undefined> => {
    const excludedIds = new Set(options?.excludedAccountIds);
    excludedIds.add(fromAccountId);
    const excludedTokens = new Set(options?.excludedTokens);

    const store = loadAccountStore(true);
    const currentTargetId = targetAccountId(store);
    if (currentTargetId && currentTargetId !== fromAccountId) {
      const adopted = store.accounts[currentTargetId];
      if (adopted && !excludedIds.has(adopted.accountId) && !excludedTokens.has(adopted.access)) {
        try {
          const freshAdopted = await ensureFresh(adopted);
          if (freshAdopted !== adopted) {
            store.accounts[freshAdopted.accountId] = freshAdopted;
            saveAccountStore(store);
            if (stickyTarget === "global") {
              writeActiveCredential(freshAdopted);
            }
          }
          return { account: freshAdopted, apiKey: apiKeyFor(freshAdopted), hopsUsed: 1 };
        } catch (err) {
          options?.onCandidateRefreshError?.(adopted, err);
          if (err instanceof OAuthRefreshError && err.retryable) {
            return undefined;
          }
          excludedIds.add(adopted.accountId);
        }
      }
    }

    const requestedHops = options?.maxHops ?? resolveMaxStickyHops();
    const hopBudget = Math.max(0, Math.min(50, Math.trunc(requestedHops)));
    let attempts = 0;

    while (attempts < hopBudget) {
      const candidate = options?.selectCandidate
        ? options.selectCandidate(
            Object.values(store.accounts),
            targetAccountId(store),
            excludedIds,
            excludedTokens,
          )
        : sortedAccounts(store).find(
            (account) => !excludedIds.has(account.accountId) && !excludedTokens.has(account.access),
          );
      if (!candidate) return undefined;

      let fresh: StoredAccount;
      try {
        fresh = await ensureFresh(candidate);
      } catch (err) {
        options?.onCandidateRefreshError?.(candidate, err);
        if (err instanceof OAuthRefreshError && err.retryable) {
          return undefined;
        }
        excludedIds.add(candidate.accountId);
        attempts++;
        continue;
      }

      if (!fresh.access || excludedTokens.has(fresh.access)) {
        excludedIds.add(candidate.accountId);
        attempts++;
        continue;
      }

      const latestStore = loadAccountStore(true);
      const latestTargetId = targetAccountId(latestStore);
      if (latestTargetId && latestTargetId !== fromAccountId) {
        const existingTarget = latestStore.accounts[latestTargetId];
        if (
          existingTarget &&
          !excludedIds.has(existingTarget.accountId) &&
          !excludedTokens.has(existingTarget.access)
        ) {
          return {
            account: existingTarget,
            apiKey: apiKeyFor(existingTarget),
            hopsUsed: attempts + 1,
          };
        }
      }

      const updated: StoredAccount = { ...fresh, lastUsedAt: Date.now() };
      latestStore.accounts[updated.accountId] = updated;
      if (stickyTarget === "image") {
        latestStore.imageActiveAccountId = updated.accountId;
        saveAccountStore(latestStore);
      } else {
        latestStore.activeAccountId = updated.accountId;
        saveAccountStore(latestStore);
        writeActiveCredential(updated);
      }
      return { account: updated, apiKey: apiKeyFor(updated), hopsUsed: attempts + 1 };
    }

    return undefined;
  };

  const run = execute().finally(() => {
    if (inFlightRollovers.get(key) === run) {
      inFlightRollovers.delete(key);
    }
  });
  inFlightRollovers.set(key, run);
  return run;
}

export async function rolloverActiveAccount(
  fromAccountId: string,
  options?: RolloverOptions,
): Promise<AntigravityApiKey | undefined> {
  return (await rolloverActiveAccountDetails(fromAccountId, options))?.apiKey;
}
