import type { AntigravityApiKey, CredentialFailure } from "../types/types.js";
import {
  failoverToNextAccount,
  getActiveApiKey,
  loadAccountStore,
  rolloverActiveAccountDetails,
} from "../auth/accounts.js";
import { OAuthRefreshError } from "../auth/oauth.js";
import { parseApiKey } from "../client/index.js";
import { classifyHealthFailure } from "../health/classification.js";
import { resolveAccountRoutingMode, resolveMaxStickyHops } from "../settings.js";
import type { CredentialSource } from "./credentials.js";
import { PersistentCredentialSource } from "./persistent-credential-source.js";

export class AccountCredentialSource implements CredentialSource {
  private activeAccountId?: string;
  private readonly triedIds = new Set<string>();
  private stickyHops = 0;
  private rolloverEligible = false;
  private hopLimitHit?: { used: number; max: number };

  constructor(
    private readonly apiKeyGetter?: () => Promise<string | undefined> | string | undefined,
  ) {}

  forRequest(runtimeModel: string): CredentialSource {
    if (this.apiKeyGetter) {
      // Legacy custom getters have no stable identity contract, but still honor routing mode.
      const source = new AccountCredentialSource(this.apiKeyGetter);
      return {
        current: () => source.current(),
        failed: (observation) => source.failed(observation),
        rotate: (excluded) => source.rotate(excluded),
        stickyHopLimitReached: () => source.stickyHopLimitReached?.(),
      };
    }
    return new PersistentCredentialSource(runtimeModel);
  }

  private resolveCurrentActiveId(): string | undefined {
    try {
      const store = loadAccountStore();
      if (store.activeAccountId && store.accounts[store.activeAccountId]) {
        return store.activeAccountId;
      }
      const first = Object.values(store.accounts).sort(
        (a, b) => a.addedAt - b.addedAt || a.accountId.localeCompare(b.accountId),
      )[0];
      return first?.accountId;
    } catch {
      return undefined;
    }
  }

  async current(): Promise<AntigravityApiKey> {
    if (this.apiKeyGetter) {
      const raw = await this.apiKeyGetter();
      if (raw) return parseApiKey(raw);
    }
    const currentId = this.resolveCurrentActiveId();
    if (currentId) {
      this.activeAccountId = currentId;
      this.triedIds.add(currentId);
    }
    try {
      return await getActiveApiKey();
    } catch (err) {
      const mode = resolveAccountRoutingMode(currentId);
      const refreshErr = err instanceof OAuthRefreshError ? err : undefined;
      if (
        refreshErr &&
        !refreshErr.retryable &&
        mode === "sticky-failover" &&
        currentId &&
        this.stickyHops < resolveMaxStickyHops()
      ) {
        const result = await rolloverActiveAccountDetails(currentId, {
          excludedAccountIds: this.triedIds,
          maxHops: resolveMaxStickyHops() - this.stickyHops,
        });
        if (result) {
          this.stickyHops += result.hopsUsed;
          this.activeAccountId = result.account.accountId;
          this.triedIds.add(result.account.accountId);
          return result.apiKey;
        }
      }
      throw err;
    }
  }

  async failed(observation: CredentialFailure): Promise<boolean> {
    this.hopLimitHit = undefined;
    const mode = resolveAccountRoutingMode(this.activeAccountId ?? this.resolveCurrentActiveId());
    if (mode === "active-only") {
      this.rolloverEligible = false;
      return false;
    }
    const failure = classifyHealthFailure({ ...observation, now: Date.now() });
    if (mode === "pool") {
      if (failure.global) return false;
      if (failure.reason === "account_ineligible") return true;
      return failure.status !== "auth_error";
    }
    const rolloverFailure =
      !failure.global &&
      (failure.status === "hard_quota" ||
        (failure.status === "auth_error" &&
          (failure.reason === "account_ineligible" ||
            failure.reason === "authentication_required" ||
            failure.reason === "authorization_denied")));
    const maxHops = resolveMaxStickyHops();
    if (rolloverFailure && this.stickyHops >= maxHops) {
      this.hopLimitHit = { used: this.stickyHops, max: maxHops };
    }
    const eligible = rolloverFailure && this.stickyHops < maxHops;
    this.rolloverEligible = eligible;
    return eligible;
  }

  stickyHopLimitReached(): { used: number; max: number } | undefined {
    return this.hopLimitHit;
  }

  async rotate(excluded: ReadonlySet<string>): Promise<AntigravityApiKey | undefined> {
    const mode = resolveAccountRoutingMode(this.activeAccountId ?? this.resolveCurrentActiveId());
    if (mode === "active-only") return undefined;
    if (mode === "pool") return failoverToNextAccount(excluded);
    if (!this.rolloverEligible || this.stickyHops >= resolveMaxStickyHops()) return undefined;
    this.rolloverEligible = false;
    const fromId = this.activeAccountId ?? this.resolveCurrentActiveId();
    if (!fromId) return undefined;
    const result = await rolloverActiveAccountDetails(fromId, {
      excludedAccountIds: this.triedIds,
      excludedTokens: excluded,
      maxHops: resolveMaxStickyHops() - this.stickyHops,
    });
    if (!result) return undefined;
    this.stickyHops += result.hopsUsed;
    this.activeAccountId = result.account.accountId;
    this.triedIds.add(result.account.accountId);
    return result.apiKey;
  }
}
