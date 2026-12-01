import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { updateAntigravitySettings } from "../settings.js";
import { redactSecrets } from "../utils/security.js";
import { authPath, loadAccountStore, writeActiveCredential, type StoredAccount } from "./accounts.js";

const QUARANTINE_FILE = "antigravity-quarantine.json";
const MAX_ERROR_MESSAGE_LEN = 240;

export type QuarantinedAccountEntry = {
	accountId: string;
	email?: string;
	projectId?: string;
	reason: "not_eligible_code_assist";
	httpStatus: 403;
	errorMessage: string;
	quarantinedAt: string;
	source: "runtime" | "prune";
	account: StoredAccount;
};

export type QuarantineFile = {
	version: 1;
	updatedAt: string;
	accounts: Record<string, QuarantinedAccountEntry>;
};

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || getAgentDir();
}

export function quarantineFilePath(): string {
	return join(agentDir(), QUARANTINE_FILE);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function isStoredAccount(value: unknown): value is StoredAccount {
	if (!isObject(value)) return false;
	return typeof value.refresh === "string" && value.refresh.length > 0;
}

export function sanitizeQuarantineError(raw?: string): string {
	if (!raw) return "HTTP 403 account ineligible for Gemini Code Assist";
	let text = raw;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (isObject(parsed)) {
			const root = isObject(parsed.error) ? parsed.error : parsed;
			if (typeof root.message === "string" && root.message.trim()) {
				text = root.message;
			}
		}
	} catch {
		text = raw;
	}
	const clean = redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_MESSAGE_LEN);
	return clean || "HTTP 403 account ineligible for Gemini Code Assist";
}

function writePrivateJsonAtomic(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const tempPath = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		chmodSync(tempPath, 0o600);
		renameSync(tempPath, path);
		chmodSync(path, 0o600);
	} finally {
		if (existsSync(tempPath)) {
			try {
				unlinkSync(tempPath);
			} catch (error) {
				void error;
			}
		}
	}
}

export function loadQuarantineStore(): QuarantineFile {
	const path = quarantineFilePath();
	if (!existsSync(path)) {
		return {
			version: 1,
			updatedAt: new Date(0).toISOString(),
			accounts: {},
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw new Error(`Antigravity quarantine store is unreadable: ${path}`);
	}
	if (!isObject(parsed) || parsed.version !== 1 || !isObject(parsed.accounts)) {
		throw new Error(`Antigravity quarantine store has unsupported schema: ${path}`);
	}
	const accounts: Record<string, QuarantinedAccountEntry> = {};
	for (const [key, raw] of Object.entries(parsed.accounts)) {
		if (!isObject(raw) || !isStoredAccount(raw.account)) continue;
		const accountId =
			typeof raw.accountId === "string" && raw.accountId.trim() ? raw.accountId : key;
		accounts[accountId] = {
			accountId,
			...(typeof raw.email === "string" && raw.email ? { email: raw.email } : {}),
			...(typeof raw.projectId === "string" && raw.projectId ? { projectId: raw.projectId } : {}),
			reason: "not_eligible_code_assist",
			httpStatus: 403,
			errorMessage:
				typeof raw.errorMessage === "string"
					? sanitizeQuarantineError(raw.errorMessage)
					: "HTTP 403 account ineligible for Gemini Code Assist",
			quarantinedAt:
				typeof raw.quarantinedAt === "string" && raw.quarantinedAt
					? raw.quarantinedAt
					: new Date(0).toISOString(),
			source: raw.source === "prune" ? "prune" : "runtime",
			account: { ...raw.account, accountId: raw.account.accountId || accountId },
		};
	}
	return {
		version: 1,
		updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
		accounts,
	};
}

function findAccountInStore(
	accounts: Record<string, StoredAccount>,
	selector: string,
): StoredAccount | undefined {
	const normalized = selector.trim().toLowerCase();
	if (!normalized) return undefined;
	return Object.values(accounts).find(
		(account) =>
			account.accountId.toLowerCase() === normalized ||
			account.email?.trim().toLowerCase() === normalized,
	);
}

function mostRecentAccount(accounts: Record<string, StoredAccount>): StoredAccount | undefined {
	return Object.values(accounts).sort((a, b) => {
		if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
		if (a.addedAt !== b.addedAt) return a.addedAt - b.addedAt;
		return a.accountId.localeCompare(b.accountId);
	})[0];
}

export function quarantineAccount(
	selector: string,
	meta: { projectId?: string; errorMessage: string; source: "runtime" | "prune" },
): { quarantined: boolean; entry?: QuarantinedAccountEntry } {
	const store = loadAccountStore();
	const target = findAccountInStore(store.accounts, selector);
	if (!target) {
		return { quarantined: false };
	}

	const nowIso = new Date().toISOString();
	const projectId = meta.projectId || target.projectId;
	const entry: QuarantinedAccountEntry = {
		accountId: target.accountId,
		...(target.email ? { email: target.email } : {}),
		...(projectId ? { projectId } : {}),
		reason: "not_eligible_code_assist",
		httpStatus: 403,
		errorMessage: sanitizeQuarantineError(meta.errorMessage),
		quarantinedAt: nowIso,
		source: meta.source,
		account: target,
	};

	// Persist quarantine entry first so a crash or disk error never drops credentials.
	const quarantine = loadQuarantineStore();
	quarantine.accounts[target.accountId] = entry;
	quarantine.updatedAt = nowIso;
	writePrivateJsonAtomic(quarantineFilePath(), quarantine);

	const wasActive = store.activeAccountId === target.accountId;
	delete store.accounts[target.accountId];
	let next: StoredAccount | undefined;
	if (wasActive) {
		next = mostRecentAccount(store.accounts);
		store.activeAccountId = next?.accountId;
	}
	updateAntigravitySettings(store);

	if (wasActive && (next !== undefined || existsSync(authPath()))) {
		writeActiveCredential(next);
	}
	return { quarantined: true, entry };
}

export function restoreQuarantinedAccount(selector: string): StoredAccount | undefined {
	const normalized = selector.trim().toLowerCase();
	if (!normalized) return undefined;

	const quarantine = loadQuarantineStore();
	const matched = Object.entries(quarantine.accounts).find(
		([key, entry]) =>
			key.toLowerCase() === normalized ||
			entry.accountId.toLowerCase() === normalized ||
			entry.email?.trim().toLowerCase() === normalized ||
			entry.account.email?.trim().toLowerCase() === normalized,
	);
	if (!matched) return undefined;

	const [key, entry] = matched;
	// Restore into pi-antigravity.json first before removing from quarantine.
	const store = loadAccountStore();
	store.accounts[entry.account.accountId] = entry.account;
	const shouldActivate = !store.activeAccountId;
	if (shouldActivate) {
		store.activeAccountId = entry.account.accountId;
	}
	updateAntigravitySettings(store);
	if (shouldActivate) {
		writeActiveCredential(entry.account);
	}

	delete quarantine.accounts[key];
	quarantine.updatedAt = new Date().toISOString();
	writePrivateJsonAtomic(quarantineFilePath(), quarantine);
	return entry.account;
}

export function listQuarantinedAccounts(): Omit<QuarantinedAccountEntry, "account">[] {
	return Object.values(loadQuarantineStore().accounts).map(
		({ account: _account, ...summary }) => summary,
	);
}
