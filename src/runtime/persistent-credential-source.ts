import { randomUUID } from "node:crypto";
import {
  getAccountApiKey,
  loadAccountStore,
  rolloverActiveAccountDetails,
  syncCurrentAuth,
} from "../auth/accounts.js";
import { quarantineAccount, sanitizeQuarantineError } from "../auth/quarantine.js";
import { OAuthRefreshError } from "../auth/oauth.js";
import { setHealthSelection, type HealthSelection } from "../diagnostics/diagnostics.js";
import { classifyHealthFailure } from "../health/classification.js";
import { healthScope, recordKey } from "../health/scope.js";
import { HealthPoolError, scopeFor, selectAccount } from "../health/selection.js";
import { HealthStore, healthStorePath } from "../health/store.js";
import type { HealthFailure, HealthScope } from "../health/types.js";
import { resolveAccountRoutingMode, resolveMaxStickyHops } from "../settings.js";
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
function isStickyRolloverFailure(failure: HealthFailure): boolean {
  if (failure.global) return false;
  return (
    failure.status === "hard_quota" ||
    (failure.status === "auth_error" &&
      (failure.reason === "account_ineligible" || failure.reason === "authentication_required"))
  );
}

/** Per-request state, never shared by concurrent streams using the default source. */
export class PersistentCredentialSource implements CredentialSource {
  private readonly reservationId = randomUUID();
  private readonly triedIds = new Set<string>();
  private scope?: HealthScope;
  private accountId?: string;
  private creds?: AntigravityApiKey;
  private selection?: HealthSelection;
  private stickyHops = 0;
  private rolloverEligible = false;

  constructor(
    private model: string,
    private readonly store = new HealthStore(healthStorePath()),
    private readonly now: () => number = () => Date.now(),
  ) {}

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
    const remaining = resolveMaxStickyHops() - this.stickyHops;
    if (remaining <= 0) return undefined;
    const result = await rolloverActiveAccountDetails(fromAccountId, {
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
    this.stickyHops += result.hopsUsed;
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
    const mode = resolveAccountRoutingMode(accounts.activeAccountId);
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
          activeAccountId: accounts.activeAccountId,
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
        const effectiveMode = resolveAccountRoutingMode(chosen.account.accountId);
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
        // Pool mode: exclude this account and continue cycling.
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

  async rotate(excluded: ReadonlySet<string>): Promise<AntigravityApiKey | undefined> {
    const mode = resolveAccountRoutingMode(this.accountId);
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
    if (!this.scope || !this.accountId) {
      this.rolloverEligible = false;
      return false;
    }
    const mode = resolveAccountRoutingMode(this.accountId);
    const failure = classifyHealthFailure({ ...observation, now: this.now() });
    if (this.selection) {
      this.selection.lastFailureClass = failure.status;
      setHealthSelection(this.selection);
    }
    if (failure.global) {
      this.rolloverEligible = false;
      return false;
    }
    const scope = healthScope(this.accountId, observation.projectId, observation.runtimeModel);
    this.store.update((state) => {
      const key = recordKey(scope);
      const previous = state.records[key];
      const keepPrevious = previous && previous.cooldownUntil > failure.cooldownUntil;
      state.records[key] = {
        ...previous,
        ...scope,
        status: keepPrevious ? previous.status : failure.status,
        reason: keepPrevious ? previous.reason : failure.reason,
        cooldownUntil: keepPrevious ? previous.cooldownUntil : failure.cooldownUntil,
        retryAfterUntil: keepPrevious ? previous.retryAfterUntil : failure.retryAfterUntil,
        responseStatus: failure.responseStatus,
        projectWide: keepPrevious ? previous.projectWide : failure.projectWide,
        observedAt: this.now(),
      };
      delete state.reservations[this.reservationId];
    });
    if (failure.reason === "account_ineligible") {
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
    if (mode === "active-only") {
      this.rolloverEligible = false;
      return false;
    }
    if (mode === "sticky-failover") {
      const eligible = isStickyRolloverFailure(failure) && this.stickyHops < resolveMaxStickyHops();
      this.rolloverEligible = eligible;
      return eligible;
    }
    if (failure.reason === "account_ineligible") return true;
    return failure.status !== "auth_error";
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
