import { randomUUID } from "node:crypto";
import {
  getAccountApiKey,
  loadAccountStore,
  rolloverActiveAccountDetails,
  syncCurrentAuth,
  type AccountsFile,
  type StickyTarget,
} from "../auth/accounts.js";
import { quarantineAccount, sanitizeQuarantineError } from "../auth/quarantine.js";
import { OAuthRefreshError } from "../auth/oauth.js";
import { setHealthSelection, type HealthSelection } from "../diagnostics/diagnostics.js";
import { classifyHealthFailure } from "../health/classification.js";
import { healthScope, recordKey } from "../health/scope.js";
import { blockingRecord, HealthPoolError, scopeFor, selectAccount } from "../health/selection.js";
import { HealthStore, healthStorePath } from "../health/store.js";
import type { HealthFailure, HealthRecord, HealthScope } from "../health/types.js";
import { isAntigravityImageModelId } from "../models/image-catalog.js";
import {
  resolveAccountRoutingMode,
  resolveImageSettings,
  resolveMaxStickyHops,
  type AccountRoutingMode,
} from "../settings.js";
import type { AntigravityApiKey, CredentialFailure, CredentialSource } from "../types/types.js";
import { antigravityEnv } from "../utils/util.js";
/** Transient refresh failure cooldown — 60 seconds (same as transient 429). */
const REFRESH_TRANSIENT_COOLDOWN_MS = 60_000;
/** Permanent refresh failure cooldown — 5 minutes (same as auth_error 401/403). */
const REFRESH_PERMANENT_COOLDOWN_MS = 300_000;

function maxRefreshFallbacks(): number {
  const raw = antigravityEnv("OAUTH_MAX_REFRESH_FALLBACKS");
  if (!raw || !/^\d+$/.test(raw)) return 3;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= 100 ? value : 3;
}

/** Only hard quota exhaustion or permanent account/auth failures qualify for sticky rollover. */
function isBareQuotaExhaustedError(failure: HealthFailure, rawBody?: string): boolean {
  if (failure.global || failure.status === "auth_error") return false;
  return (
    failure.status === "transient_429" ||
    /resource has been exhausted|RESOURCE_EXHAUSTED/i.test(rawBody ?? "")
  );
}

/** Only hard quota exhaustion or permanent account/auth failures qualify for sticky rollover. */
function isStickyRolloverFailure(
  failure: HealthFailure,
  options: { rolloverOnQuota: boolean; rolloverOnTransient429: boolean; rawBody?: string },
): boolean {
  if (failure.global) return false;
  if (failure.status === "hard_quota") return options.rolloverOnQuota;
  if (options.rolloverOnTransient429 && isBareQuotaExhaustedError(failure, options.rawBody)) {
    return true;
  }
  return (
    failure.status === "auth_error" &&
    (failure.reason === "account_ineligible" ||
      failure.reason === "authentication_required" ||
      failure.reason === "authorization_denied")
  );
}

function isStickyRolloverRecord(
  record: Pick<HealthRecord, "status" | "reason">,
  rolloverOnQuota: boolean,
): boolean {
  return (
    (rolloverOnQuota && record.status === "hard_quota") ||
    (record.status === "auth_error" &&
      (record.reason === "account_ineligible" ||
        record.reason === "authentication_required" ||
        record.reason === "authorization_denied"))
  );
}

export type PersistentCredentialSourceOptions = {
  store?: HealthStore;
  now?: () => number;
  stickyTarget?: StickyTarget;
  maxHops?: number;
  rolloverOnQuota?: boolean;
  rolloverOnTransient429?: boolean;
};

/** Per-request state, never shared by concurrent streams using the default source. */
export class PersistentCredentialSource implements CredentialSource {
  private readonly reservationId = randomUUID();
  private readonly triedIds = new Set<string>();
  private readonly store: HealthStore;
  private readonly now: () => number;
  private readonly stickyTarget: StickyTarget;
  private readonly maxHops?: number;
  private readonly rolloverOnQuota: boolean;
  private readonly rolloverOnTransient429: boolean;
  private scope?: HealthScope;
  private accountId?: string;
  private creds?: AntigravityApiKey;
  private selection?: HealthSelection;
  private stickyHops = 0;
  private rolloverEligible = false;
  private hopLimitHit?: { used: number; max: number };

  constructor(
    private model: string,
    storeOrOptions: HealthStore | PersistentCredentialSourceOptions = new HealthStore(
      healthStorePath(),
    ),
    now: () => number = () => Date.now(),
    options?: {
      stickyTarget?: StickyTarget;
      maxHops?: number;
      rolloverOnQuota?: boolean;
      rolloverOnTransient429?: boolean;
    },
  ) {
    if (storeOrOptions instanceof HealthStore) {
      this.store = storeOrOptions;
      this.now = now;
      this.stickyTarget = options?.stickyTarget ?? "global";
      this.maxHops = options?.maxHops;
      this.rolloverOnQuota = options?.rolloverOnQuota ?? true;
      this.rolloverOnTransient429 = options?.rolloverOnTransient429 ?? false;
    } else {
      this.store = storeOrOptions.store ?? new HealthStore(healthStorePath());
      this.now = storeOrOptions.now ?? now;
      this.stickyTarget = storeOrOptions.stickyTarget ?? options?.stickyTarget ?? "global";
      this.maxHops = storeOrOptions.maxHops ?? options?.maxHops;
      this.rolloverOnQuota = storeOrOptions.rolloverOnQuota ?? options?.rolloverOnQuota ?? true;
      this.rolloverOnTransient429 =
        storeOrOptions.rolloverOnTransient429 ?? options?.rolloverOnTransient429 ?? false;
    }
  }

  private effectiveMaxHops(): number {
    if (this.maxHops !== undefined && Number.isFinite(this.maxHops)) {
      return Math.max(0, Math.min(50, Math.trunc(this.maxHops)));
    }
    return resolveMaxStickyHops();
  }

  private resolveRoutingContext(
    accounts: Pick<AccountsFile, "activeAccountId" | "imageActiveAccountId">,
    candidateAccountId?: string,
  ): { mode: AccountRoutingMode; pinnedAccountId: string | undefined } {
    const activeMode = resolveAccountRoutingMode(accounts.activeAccountId);
    if (this.stickyTarget === "image") {
      const imageRouting = resolveImageSettings().imageAccountRouting;
      if (activeMode === "active-only" || imageRouting === "active-only") {
        return { mode: "active-only", pinnedAccountId: accounts.activeAccountId };
      }
      if (imageRouting === "shared") {
        return {
          mode: resolveAccountRoutingMode(candidateAccountId ?? accounts.activeAccountId),
          pinnedAccountId: accounts.activeAccountId,
        };
      }
      const pinnedAccountId = accounts.imageActiveAccountId ?? accounts.activeAccountId;
      const candidateMode = resolveAccountRoutingMode(candidateAccountId ?? pinnedAccountId);
      return {
        mode: candidateMode === "active-only" ? "active-only" : "sticky-failover",
        pinnedAccountId,
      };
    }
    return {
      mode: resolveAccountRoutingMode(candidateAccountId ?? accounts.activeAccountId),
      pinnedAccountId: accounts.activeAccountId,
    };
  }
  private resolveRuntimeMode(candidateAccountId?: string): AccountRoutingMode {
    if (this.stickyTarget === "image") {
      try {
        return this.resolveRoutingContext(loadAccountStore(true), candidateAccountId).mode;
      } catch {
        // Fall back to candidate-only resolution if the store cannot be read.
      }
    }
    return resolveAccountRoutingMode(candidateAccountId);
  }
  private recordRefreshFailure(scope: HealthScope, refreshErr: OAuthRefreshError): void {
    const cooldownMs = refreshErr.retryable
      ? REFRESH_TRANSIENT_COOLDOWN_MS
      : REFRESH_PERMANENT_COOLDOWN_MS;
    this.store.update((state) => {
      const key = recordKey(scope);
      const previous = state.records[key];
      const cooldownUntil = this.now() + cooldownMs;
      const keepPrevious = previous && previous.cooldownUntil > cooldownUntil;
      state.records[key] = {
        ...previous,
        ...scope,
        status: keepPrevious
          ? previous.status
          : refreshErr.retryable
            ? "temporary_unavailable"
            : "auth_error",
        reason: keepPrevious
          ? previous.reason
          : refreshErr.retryable
            ? "provider_unavailable"
            : "authentication_required",
        cooldownUntil: keepPrevious ? previous.cooldownUntil : cooldownUntil,
        observedAt: this.now(),
      };
      delete state.reservations[this.reservationId];
    });
  }

  private async performStickyRollover(
    fromAccountId: string,
    excludedAccountIds: ReadonlySet<string>,
    excludedTokens: ReadonlySet<string>,
  ): Promise<AntigravityApiKey | undefined> {
    const remaining = this.effectiveMaxHops() - this.stickyHops;
    if (remaining <= 0) return undefined;
    this.triedIds.add(fromAccountId);
    const result = await rolloverActiveAccountDetails(fromAccountId, {
      stickyTarget: this.stickyTarget,
      excludedAccountIds,
      excludedTokens,
      maxHops: remaining,
      selectCandidate: (accounts, activeAccountId, exclIds, exclToks) => {
        const chosen = this.store.update((state) =>
          selectAccount({
            state,
            accounts,
            activeAccountId,
            model: this.model,
            excluded: exclIds,
            excludedTokens: exclToks,
            reservationId: this.reservationId,
            now: this.now(),
            skipReservations: true,
            sequentialOrder: true,
          }),
        );
        return chosen instanceof HealthPoolError ? undefined : chosen.account;
      },
      onCandidateRefreshError: (account, err) => {
        if (err instanceof OAuthRefreshError) {
          this.recordRefreshFailure(scopeFor(account, this.model), err);
        }
      },
    });
    if (!result) return undefined;
    this.stickyHops +=
      result.account.accountId !== fromAccountId ? Math.max(1, result.hopsUsed) : result.hopsUsed;
    this.accountId = result.account.accountId;
    this.triedIds.add(result.account.accountId);
    this.scope = healthScope(result.account.accountId, result.apiKey.projectId, this.model);
    this.creds = result.apiKey;
    this.selection = {
      selectedAccount: result.account.accountId,
      runtimeModel: this.model,
      rotationCount: (this.selection?.rotationCount ?? 0) + 1,
      skipReasons: this.selection?.skipReasons ?? {},
      basis: this.selection?.basis ?? "unknown",
      lastFailureClass: this.selection?.lastFailureClass,
    };
    setHealthSelection(this.selection);
    return result.apiKey;
  }

  private async select(
    excludedTokens: ReadonlySet<string>,
    preferredAccountId?: string,
  ): Promise<AntigravityApiKey> {
    let accounts = loadAccountStore(true);
    if (!Object.keys(accounts.accounts).length) {
      // Import the legacy auth-only case once; health updates never activate an account.
      syncCurrentAuth();
      accounts = loadAccountStore(true);
    }
    const { mode, pinnedAccountId } = this.resolveRoutingContext(accounts);
    const isPool = mode === "pool";
    const refreshExcluded = new Set<string>();
    let consecutiveTransient = 0;
    let lastRefreshError: OAuthRefreshError | undefined;
    const cap = maxRefreshFallbacks();
    for (;;) {
      const combinedExcluded = new Set([
        ...[...this.triedIds].filter((id) => id !== this.scope?.accountId || !preferredAccountId),
        ...refreshExcluded,
      ]);
      const chosen = this.store.update((state) =>
        selectAccount({
          state,
          accounts: Object.values(accounts.accounts),
          activeAccountId: isPool
            ? accounts.activeAccountId
            : (preferredAccountId ?? pinnedAccountId),
          model: this.model,
          excluded: combinedExcluded,
          excludedTokens,
          reservationId: this.reservationId,
          now: this.now(),
          preferredAccountId: isPool ? preferredAccountId : undefined,
          singleAccountOnly: !isPool,
          skipReservations: !isPool,
        }),
      );
      if (chosen instanceof HealthPoolError) {
        // If we got here because of refresh failures, rethrow the last refresh error
        // instead of a generic pool-exhaustion error.
        if (lastRefreshError) throw lastRefreshError;
        if (
          mode === "sticky-failover" &&
          pinnedAccountId &&
          !preferredAccountId &&
          chosen.skipReasons.cooldown > 0
        ) {
          const pinnedAccount = accounts.accounts[pinnedAccountId];
          const blocker = pinnedAccount
            ? blockingRecord(this.store.snapshot(), scopeFor(pinnedAccount, this.model), this.now())
            : undefined;
          if (blocker && isStickyRolloverRecord(blocker, this.rolloverOnQuota)) {
            this.triedIds.add(pinnedAccountId);
            const rolled = await this.performStickyRollover(
              pinnedAccountId,
              new Set([...combinedExcluded, pinnedAccountId]),
              excludedTokens,
            );
            if (rolled) return rolled;
          }
        }
        setHealthSelection({
          selectedAccount: "none",
          runtimeModel: this.model,
          rotationCount: this.selection?.rotationCount ?? 0,
          skipReasons: chosen.skipReasons,
          basis: "unknown",
          lastFailureClass: this.selection?.lastFailureClass,
        });
        throw chosen;
      }
      const changedIdentity =
        this.scope !== undefined && this.scope.accountId !== chosen.scope.accountId;
      this.scope = chosen.scope;
      this.accountId = chosen.account.accountId;
      this.triedIds.add(chosen.scope.accountId);
      this.selection = {
        selectedAccount: chosen.scope.accountId,
        runtimeModel: chosen.scope.model,
        rotationCount: (this.selection?.rotationCount ?? 0) + Number(changedIdentity),
        skipReasons: chosen.skipReasons,
        basis: chosen.basis,
        lastFailureClass: this.selection?.lastFailureClass,
      };
      setHealthSelection(this.selection);
      try {
        this.creds = await getAccountApiKey(chosen.account.accountId);
        return this.creds;
      } catch (err) {
        const refreshErr = err instanceof OAuthRefreshError ? err : undefined;
        if (!refreshErr) throw err;
        lastRefreshError = refreshErr;
        // Record a health cooldown so other concurrent requests also skip this account.
        this.recordRefreshFailure(chosen.scope, refreshErr);
        // Active-only and transient OAuth failures stay pinned without waking idle accounts.
        const effectiveMode = this.resolveRoutingContext(accounts, chosen.account.accountId).mode;
        if (
          effectiveMode === "active-only" ||
          (effectiveMode === "sticky-failover" && refreshErr.retryable)
        ) {
          throw refreshErr;
        }
        if (effectiveMode === "sticky-failover") {
          const rolled = await this.performStickyRollover(
            chosen.account.accountId,
            new Set([...this.triedIds, ...refreshExcluded]),
            excludedTokens,
          );
          if (rolled) return rolled;
          throw refreshErr;
        }
        refreshExcluded.add(chosen.scope.accountId);
        if (!refreshErr.retryable) continue;
        consecutiveTransient++;
        if (consecutiveTransient >= cap) throw refreshErr;
      }
    }
  }

  async current(): Promise<AntigravityApiKey> {
    return this.creds ?? this.select(new Set());
  }

  identity(): string | undefined {
    return this.scope?.accountId;
  }

  selectedAccountId(): string | undefined {
    return this.accountId;
  }

  stickyHopLimitReached(): { used: number; max: number } | undefined {
    return this.hopLimitHit;
  }

  async rotate(excluded: ReadonlySet<string>): Promise<AntigravityApiKey | undefined> {
    const mode = this.resolveRuntimeMode(this.accountId);
    if (mode === "pool") return this.select(excluded);
    if (mode === "active-only") return undefined;
    if (!this.rolloverEligible || !this.accountId) return undefined;
    this.rolloverEligible = false;
    return this.performStickyRollover(this.accountId, this.triedIds, excluded);
  }

  async prepare(model: string, projectId: string): Promise<AntigravityApiKey> {
    if (!this.creds || !this.scope || !this.accountId) return this.current();
    const nextScope = healthScope(this.accountId, projectId, model);
    if (recordKey(nextScope) === recordKey(this.scope)) return this.creds;
    this.model = model;
    return this.select(new Set(), this.accountId);
  }

  async failed(observation: CredentialFailure): Promise<boolean> {
    this.hopLimitHit = undefined;
    if (!this.scope || !this.accountId) {
      this.rolloverEligible = false;
      return false;
    }
    const mode = this.resolveRuntimeMode(this.accountId);
    const failure = classifyHealthFailure({ ...observation, now: this.now() });
    if (this.selection) {
      this.selection.lastFailureClass = failure.status;
      setHealthSelection(this.selection);
    }
    if (failure.global) {
      this.rolloverEligible = false;
      return false;
    }
    const projectWide =
      this.stickyTarget === "image" || isAntigravityImageModelId(observation.runtimeModel)
        ? false
        : failure.projectWide;
    const promoteBareQuota =
      this.rolloverOnTransient429 && isBareQuotaExhaustedError(failure, observation.body);
    const recordedStatus = promoteBareQuota ? "hard_quota" : failure.status;
    const recordedReason = promoteBareQuota ? "quota_exhausted" : failure.reason;
    const recordedCooldownUntil = promoteBareQuota
      ? Math.max(failure.cooldownUntil, this.now() + 60_000)
      : failure.cooldownUntil;
    const scope = healthScope(this.accountId, observation.projectId, observation.runtimeModel);
    this.store.update((state) => {
      const key = recordKey(scope);
      const previous = state.records[key];
      const keepPrevious = previous && previous.cooldownUntil > recordedCooldownUntil;
      state.records[key] = {
        ...previous,
        ...scope,
        status: keepPrevious ? previous.status : recordedStatus,
        reason: keepPrevious ? previous.reason : recordedReason,
        cooldownUntil: keepPrevious ? previous.cooldownUntil : recordedCooldownUntil,
        retryAfterUntil: keepPrevious ? previous.retryAfterUntil : failure.retryAfterUntil,
        responseStatus: failure.responseStatus,
        projectWide: keepPrevious ? previous.projectWide : projectWide,
        observedAt: this.now(),
      };
      delete state.reservations[this.reservationId];
    });
    if (mode === "active-only") {
      this.rolloverEligible = false;
      return false;
    }
    const isQuotaFailure =
      failure.status === "hard_quota" ||
      isBareQuotaExhaustedError(failure, observation.body);
    const maxHops = this.effectiveMaxHops();
    const rolloverFailure =
      mode === "sticky-failover" &&
      isStickyRolloverFailure(failure, {
        rolloverOnQuota: this.rolloverOnQuota,
        rolloverOnTransient429: this.rolloverOnTransient429,
        rawBody: observation.body,
      });
    if (rolloverFailure && this.stickyHops >= maxHops) {
      this.hopLimitHit = { used: this.stickyHops, max: maxHops };
    }
    const eligible =
      mode === "sticky-failover"
        ? rolloverFailure && this.stickyHops < maxHops
        : isQuotaFailure
          ? this.rolloverOnQuota
          : failure.reason === "account_ineligible" || failure.status !== "auth_error";
    if (
      failure.reason === "account_ineligible" &&
      this.stickyTarget !== "image" &&
      (mode === "pool" || eligible)
    ) {
      try {
        quarantineAccount(this.accountId, {
          projectId: observation.projectId,
          errorMessage: sanitizeQuarantineError(observation.body),
          source: "runtime",
        });
      } catch {
        // Never crash the turn or lose account data on quarantine disk errors.
      }
    }
    if (mode === "sticky-failover") this.rolloverEligible = eligible;
    return eligible;
  }

  async succeeded(): Promise<void> {
    if (!this.scope) return;
    const scope = this.scope;
    this.store.update((state) => {
      const key = recordKey(scope);
      const previous = state.records[key];
      // Success cannot clear a cooldown observed by a newer sibling request.
      const cooling = previous && previous.cooldownUntil > this.now();
      state.records[key] = {
        ...previous,
        ...scope,
        status: cooling ? previous.status : "unknown",
        reason: cooling ? previous.reason : "unknown",
        cooldownUntil: cooling ? previous.cooldownUntil : 0,
        observedAt: cooling ? previous.observedAt : this.now(),
        lastSuccessAt: this.now(),
      };
      delete state.reservations[this.reservationId];
    });
  }

  async release(): Promise<void> {
    if (!this.scope) return;
    if (!this.store.snapshot().reservations[this.reservationId]) return;
    this.store.update((state) => {
      delete state.reservations[this.reservationId];
    });
  }
}
