import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join, resolve } from "node:path";
import { loadAccountStore, type StoredAccount } from "../src/auth/accounts.js";
import {
  listQuarantinedAccounts,
  loadQuarantineStore,
  quarantineAccount,
  quarantineFilePath,
  restoreQuarantinedAccount,
  type QuarantineFile,
} from "../src/auth/index.js";
import { refreshAntigravityToken } from "../src/auth/oauth.js";
import {
  antigravityHeaders,
  DEFAULT_ENDPOINT,
  defaultProjectId,
  loadCodeAssist,
} from "../src/client/client.js";
import { isIneligibleAccountFailure } from "../src/health/classification.js";
import { loadAntigravitySettings } from "../src/settings.js";
import { AntigravityRequestType, AntigravityUserAgent } from "../src/types/enums.js";
import { redactSecrets } from "../src/utils/security.js";
import { antigravityRequestEnvelope } from "../src/utils/util.js";

const PROBE_MODEL = "gemini-3.5-flash-lite";
const REFRESH_SKEW_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const PROBE_PACE_MS = 150;

type ProbeCategory = "200" | "403_ineligible" | "403_other" | "503" | "other";

type ProbeResult = {
  accountId: string;
  email?: string;
  projectId?: string;
  category: ProbeCategory;
  status?: number;
  errorMessage: string;
};

type CliOptions = {
  apply: boolean;
  dryRun: boolean;
  list: boolean;
  restore?: string;
  fromQuarantine?: string;
  agentDir?: string;
  help: boolean;
};

function printUsage(): void {
  console.log(`Usage: bun scripts/prune-ineligible-accounts.ts [options]

Options:
  --dry-run                 Probe/evaluate accounts without modifying files (default)
  --apply                   Back up pi-antigravity.json and quarantine 403 ineligible accounts
  --agent-dir <path>        Override target agent directory (default: PI_CODING_AGENT_DIR or host)
  --from-quarantine <path>  Sync quarantine decisions from an existing antigravity-quarantine.json
  --list                    List currently quarantined accounts (without tokens)
  --restore <email|id>      Restore a quarantined account back to pi-antigravity.json
  -h, --help                Show this help message`);
}

function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    apply: false,
    dryRun: false,
    list: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--list") opts.list = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--agent-dir") {
      const value = argv[++i];
      if (!value) throw new Error("--agent-dir requires a path");
      opts.agentDir = resolve(value);
    } else if (arg === "--from-quarantine") {
      const value = argv[++i];
      if (!value) throw new Error("--from-quarantine requires a file path");
      opts.fromQuarantine = resolve(value);
    } else if (arg === "--restore") {
      const value = argv[++i];
      if (!value) throw new Error("--restore requires an email or accountId");
      opts.restore = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (opts.apply && opts.dryRun) {
    throw new Error("Choose either --dry-run or --apply, not both.");
  }
  if (opts.list && (opts.apply || opts.restore || opts.fromQuarantine)) {
    throw new Error("--list cannot be combined with --apply, --restore, or --from-quarantine.");
  }
  if (opts.restore && (opts.apply || opts.dryRun || opts.fromQuarantine)) {
    throw new Error("--restore cannot be combined with --apply, --dry-run, or --from-quarantine.");
  }
  return opts;
}

function targetAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || getAgentDir();
}

function createSettingsBackup(dir: string): string {
  const settingsPath = join(dir, "pi-antigravity.json");
  const backupPath = `${settingsPath}.bak`;
  if (existsSync(settingsPath)) {
    copyFileSync(settingsPath, backupPath);
    return backupPath;
  }
  const merged = loadAntigravitySettings();
  writeFileSync(backupPath, `${JSON.stringify(merged, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return backupPath;
}

function loadSourceQuarantineFile(path: string): QuarantineFile {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    (raw as { version?: unknown }).version !== 1 ||
    !(raw as { accounts?: unknown }).accounts ||
    typeof (raw as { accounts?: unknown }).accounts !== "object"
  ) {
    throw new Error(`Invalid quarantine file: ${path}`);
  }
  return raw as QuarantineFile;
}

async function resolveAccessTokenReadOnly(account: StoredAccount): Promise<string> {
  if (account.access && account.expires > Date.now() + REFRESH_SKEW_MS) {
    return account.access;
  }
  const refreshed = await refreshAntigravityToken(account);
  if (!refreshed.access) {
    throw new Error("OAuth refresh returned no access token");
  }
  return refreshed.access;
}

async function probeAccount(account: StoredAccount): Promise<ProbeResult> {
  let token: string;
  try {
    token = await resolveAccessTokenReadOnly(account);
  } catch (error) {
    const msg = redactSecrets(error instanceof Error ? error.message : String(error));
    return {
      accountId: account.accountId,
      email: account.email,
      projectId: account.projectId,
      category: "other",
      errorMessage: `OAuth refresh failed: ${msg}`,
    };
  }

  let projectId = account.projectId;
  if (!projectId) {
    projectId =
      (await loadCodeAssist(token)) || defaultProjectId(account.email || account.accountId);
  }

  const envelope = antigravityRequestEnvelope(PROBE_MODEL, false);
  const body = JSON.stringify({
    project: projectId,
    model: PROBE_MODEL,
    request: {
      contents: [{ role: "user", parts: [{ text: "ping" }] }],
      generationConfig: { maxOutputTokens: 1 },
    },
    requestType: AntigravityRequestType.Agent,
    userAgent: AntigravityUserAgent.Antigravity,
    requestId: envelope.requestId,
  });

  try {
    const res = await fetch(`${DEFAULT_ENDPOINT}/v1internal:generateContent`, {
      method: "POST",
      headers: antigravityHeaders(token),
      body,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.status === 200) {
      await res.body?.cancel();
      return {
        accountId: account.accountId,
        email: account.email,
        projectId,
        category: "200",
        status: 200,
        errorMessage: "",
      };
    }
    const text = await res.text();
    if (isIneligibleAccountFailure(res.status, text)) {
      return {
        accountId: account.accountId,
        email: account.email,
        projectId,
        category: "403_ineligible",
        status: 403,
        errorMessage: text,
      };
    }
    const category: ProbeCategory =
      res.status === 403 ? "403_other" : res.status === 503 ? "503" : "other";
    return {
      accountId: account.accountId,
      email: account.email,
      projectId,
      category,
      status: res.status,
      errorMessage: redactSecrets(text).slice(0, 200),
    };
  } catch (error) {
    return {
      accountId: account.accountId,
      email: account.email,
      projectId,
      category: "other",
      errorMessage: redactSecrets(error instanceof Error ? error.message : String(error)),
    };
  }
}

function summarizeCategories(results: readonly ProbeResult[]): Record<ProbeCategory, number> {
  const counts: Record<ProbeCategory, number> = {
    "200": 0,
    "403_ineligible": 0,
    "403_other": 0,
    "503": 0,
    other: 0,
  };
  for (const r of results) counts[r.category]++;
  return counts;
}

function applyQuarantineBatch(
  dir: string,
  candidates: ReadonlyArray<{ accountId: string; projectId?: string; errorMessage: string }>,
): void {
  const before = Object.keys(loadAccountStore().accounts).length;
  const backupPath = createSettingsBackup(dir);
  let moved = 0;

  for (const candidate of candidates) {
    const res = quarantineAccount(candidate.accountId, {
      projectId: candidate.projectId,
      errorMessage: candidate.errorMessage,
      source: "prune",
    });
    if (res.quarantined) moved++;
  }

  const afterStore = loadAccountStore();
  const afterQuarantine = loadQuarantineStore();
  const after = Object.keys(afterStore.accounts).length;
  if (before !== after + moved) {
    throw new Error(
      `Account reconciliation mismatch: before=${before}, after=${after}, moved=${moved}`,
    );
  }
  console.log(
    `Applied quarantine: moved=${moved}, before=${before}, after=${after}, quarantined_total=${Object.keys(afterQuarantine.accounts).length}, backup=${backupPath}, quarantine=${quarantineFilePath()}`,
  );
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }
  if (opts.agentDir) {
    process.env.PI_CODING_AGENT_DIR = opts.agentDir;
  }
  const dir = targetAgentDir();

  if (opts.list) {
    const entries = listQuarantinedAccounts();
    console.log(`Quarantine file: ${quarantineFilePath()} (${entries.length} account(s))`);
    for (const entry of entries) {
      console.log(
        `  - ${entry.email || entry.accountId} (id=${entry.accountId}, project=${entry.projectId || "unknown"}, source=${entry.source}, at=${entry.quarantinedAt}): ${entry.errorMessage}`,
      );
    }
    return;
  }

  if (opts.restore) {
    const restored = restoreQuarantinedAccount(opts.restore);
    if (!restored) {
      console.error(`Quarantined account not found: ${opts.restore}`);
      process.exit(1);
    }
    console.log(
      `Restored account: ${restored.email || restored.accountId} (id=${restored.accountId}, project=${restored.projectId || "unknown"})`,
    );
    return;
  }

  const store = loadAccountStore();
  const accounts = Object.values(store.accounts);

  if (opts.fromQuarantine) {
    const sourceFile = loadSourceQuarantineFile(opts.fromQuarantine);
    const sourceEntries = Object.values(sourceFile.accounts);
    const matches: Array<{
      accountId: string;
      email?: string;
      projectId?: string;
      errorMessage: string;
    }> = [];
    for (const qEntry of sourceEntries) {
      const target = accounts.find(
        (acc) =>
          acc.accountId.toLowerCase() === qEntry.accountId.toLowerCase() ||
          (qEntry.email && acc.email?.trim().toLowerCase() === qEntry.email.trim().toLowerCase()),
      );
      if (target) {
        matches.push({
          accountId: target.accountId,
          email: target.email || qEntry.email,
          projectId: qEntry.projectId || target.projectId,
          errorMessage: qEntry.errorMessage,
        });
      }
    }
    console.log(
      `Source quarantine (${opts.fromQuarantine}): ${sourceEntries.length} entry/entries; ${matches.length} matched in ${dir} (${accounts.length} total accounts).`,
    );
    for (const match of matches) {
      console.log(
        `  - ${match.email || match.accountId} (project=${match.projectId || "unknown"})`,
      );
    }
    if (!opts.apply) {
      console.log("Dry-run only (zero files modified). Pass --apply to quarantine matched accounts.");
      return;
    }
    applyQuarantineBatch(dir, matches);
    return;
  }

  const results: ProbeResult[] = [];
  for (let i = 0; i < accounts.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, PROBE_PACE_MS));
    results.push(await probeAccount(accounts[i]));
  }

  const counts = summarizeCategories(results);
  const ineligible = results.filter((r) => r.category === "403_ineligible");
  console.log(
    `Probe summary (${dir}, ${accounts.length} accounts): 200=${counts["200"]} 403_ineligible=${counts["403_ineligible"]} 403_other=${counts["403_other"]} 503=${counts["503"]} other=${counts.other}`,
  );
  for (const item of ineligible) {
    console.log(
      `  403_ineligible: ${item.email || item.accountId} (project=${item.projectId || "unknown"})`,
    );
  }

  if (!opts.apply) {
    console.log("Dry-run only (zero files modified). Pass --apply to quarantine 403_ineligible accounts.");
    return;
  }
  applyQuarantineBatch(dir, ineligible);
}

await main();
