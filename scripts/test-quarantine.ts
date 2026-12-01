import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAccountStore, type StoredAccount } from "../src/auth/accounts.js";
import {
	listQuarantinedAccounts,
	loadQuarantineStore,
	quarantineAccount,
	quarantineFilePath,
	restoreQuarantinedAccount,
} from "../src/auth/index.js";
import {
	classifyHealthFailure,
	isIneligibleAccountFailure,
} from "../src/health/classification.js";

function makeAccount(index: number, lastUsedAt: number): StoredAccount {
	return {
		accountId: `user${index}@example.com`,
		email: `user${index}@example.com`,
		access: `fake-access-${index}`,
		refresh: `fake-refresh-${index}`,
		expires: 8_000_000_000_000_000,
		projectId: `project-${index}`,
		addedAt: index + 1,
		lastUsedAt,
	};
}

assert.equal(
	isIneligibleAccountFailure(403, "Your account is not eligible for Gemini Code Assist at this time."),
	true,
);
assert.equal(
	isIneligibleAccountFailure(
		403,
		JSON.stringify({
			error: {
				message: "Forbidden",
				details: [{ reason: "FREE_TIER_USER_NOT_ELIGIBLE" }],
			},
		}),
	),
	true,
);
assert.equal(isIneligibleAccountFailure(403, "Forbidden"), false);
assert.equal(isIneligibleAccountFailure(403, "Permission denied"), false);
assert.equal(isIneligibleAccountFailure(401, "not eligible for Gemini Code Assist"), false);
assert.equal(isIneligibleAccountFailure(429, "not eligible for Gemini Code Assist"), false);
assert.equal(isIneligibleAccountFailure(503, "not eligible for Gemini Code Assist"), false);

const now = Date.UTC(2026, 11, 1, 12);
const ineligibleClass = classifyHealthFailure({
	status: 403,
	body: "Your account is not eligible for Gemini Code Assist at this time.",
	now,
});
assert.deepEqual(ineligibleClass, {
	status: "auth_error",
	reason: "account_ineligible",
	cooldownUntil: now + 24 * 60 * 60_000,
	projectWide: false,
	global: false,
	responseStatus: 403,
});

const rawMultilineJson =
	'{"error":{"code":403,"message":"Your account is not eligible for Gemini Code\\n\\t\\tAssist at this time. If you believe this is an error,\\n\\t\\tplease email gemini-code-assist-user-feedback@google.com.","status":"PERMISSION_DENIED"}}';
assert.equal(isIneligibleAccountFailure(403, rawMultilineJson), true);
assert.equal(
	classifyHealthFailure({ status: 403, body: rawMultilineJson, now }).reason,
	"account_ineligible",
);
const truncatedJson =
	'{"error":{"code":403,"message":"Your account is not eligible for Gemini Code\\n\\t\\tAssist at this';
assert.equal(isIneligibleAccountFailure(403, truncatedJson), true);

const generic403Class = classifyHealthFailure({
	status: 403,
	body: "Permission denied",
	now,
});
assert.deepEqual(generic403Class, {
	status: "auth_error",
	reason: "authorization_denied",
	cooldownUntil: now + 300_000,
	projectWide: false,
	global: false,
	responseStatus: 403,
});
console.log("PASS classification distinguishes 403 account_ineligible from generic 403/401/429/503");

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const root = mkdtempSync(join(tmpdir(), "pi-antigravity-quarantine-"));
try {
	process.env.PI_CODING_AGENT_DIR = root;

	const a0 = makeAccount(0, 100);
	const a1 = makeAccount(1, 500);
	const a2 = makeAccount(2, 200);
	const settingsPath = join(root, "pi-antigravity.json");
	const authJsonPath = join(root, "auth.json");
	writeFileSync(
		settingsPath,
		JSON.stringify(
			{
				version: 1,
				activeAccountId: a0.accountId,
				accounts: {
					[a0.accountId]: a0,
					[a1.accountId]: a1,
					[a2.accountId]: a2,
				},
			},
			null,
			2,
		) + "\n",
	);
	const initialAuth = JSON.stringify(
		{
			antigravity: {
				type: "oauth",
				email: a0.email,
				access: a0.access,
				refresh: a0.refresh,
				expires: a0.expires,
				projectId: a0.projectId,
			},
			other: { type: "api", key: "keep-me" },
		},
		null,
		2,
	);
	writeFileSync(authJsonPath, initialAuth);

	const missing = quarantineAccount("nobody@example.com", {
		errorMessage: "not eligible for Gemini Code Assist",
		source: "runtime",
	});
	assert.equal(missing.quarantined, false);
	assert.equal(existsSync(quarantineFilePath()), false);

	const nonActive = quarantineAccount(a2.accountId, {
		projectId: "proj-override-2",
		errorMessage: "Your account is not eligible for Gemini Code Assist Bearer ya29.secret-token",
		source: "runtime",
	});
	assert.equal(nonActive.quarantined, true);
	assert.equal(readFileSync(authJsonPath, "utf8"), initialAuth);
	assert.equal(loadAccountStore().activeAccountId, a0.accountId);
	assert.equal(Object.keys(loadAccountStore().accounts).length, 2);
	assert(!nonActive.entry?.errorMessage.includes("ya29.secret-token"));

	const activeRes = quarantineAccount(a0.email!, {
		projectId: a0.projectId,
		errorMessage: "Your account is not eligible for Gemini Code Assist at this time.",
		source: "prune",
	});
	assert.equal(activeRes.quarantined, true);
	const afterStore = loadAccountStore();
	assert.equal(afterStore.activeAccountId, a1.accountId);
	assert.deepEqual(Object.keys(afterStore.accounts), [a1.accountId]);
	const updatedAuth = JSON.parse(readFileSync(authJsonPath, "utf8")) as {
		antigravity?: { email?: string };
		other?: { key?: string };
	};
	assert.equal(updatedAuth.antigravity?.email, a1.email);
	assert.equal(updatedAuth.other?.key, "keep-me");

	const qStore = loadQuarantineStore();
	assert.equal(qStore.version, 1);
	assert.equal(qStore.accounts[a0.accountId]?.reason, "not_eligible_code_assist");
	assert.equal(qStore.accounts[a0.accountId]?.httpStatus, 403);
	assert.equal(qStore.accounts[a0.accountId]?.source, "prune");
	assert.deepEqual(qStore.accounts[a0.accountId]?.account, a0);

	const summaries = listQuarantinedAccounts();
	assert.equal(summaries.length, 2);
	const serialized = JSON.stringify(summaries);
	assert(!serialized.includes("fake-refresh"));
	assert(!serialized.includes("fake-access"));

	const restored = restoreQuarantinedAccount(a0.accountId);
	assert.deepEqual(restored, a0);
	assert.deepEqual(loadAccountStore().accounts[a0.accountId], a0);
	assert.equal(loadQuarantineStore().accounts[a0.accountId], undefined);
	assert.equal(listQuarantinedAccounts().length, 1);

	const targetA1 = makeAccount(1, 500);
	const targetA2 = makeAccount(2, 200);
	writeFileSync(
		join(root, "source-q.json"),
		readFileSync(quarantineFilePath(), "utf8"),
	);
	const targetRoot = mkdtempSync(join(tmpdir(), "pi-antigravity-target-"));
	try {
		writeFileSync(
			join(targetRoot, "pi-antigravity.json"),
			JSON.stringify(
				{
					version: 1,
					activeAccountId: targetA2.accountId,
					accounts: {
						[targetA1.accountId]: targetA1,
						[targetA2.accountId]: targetA2,
					},
				},
				null,
				2,
			) + "\n",
		);
		const dryRun = spawnSync(
			"bun",
			[
				"scripts/prune-ineligible-accounts.ts",
				"--agent-dir",
				targetRoot,
				"--from-quarantine",
				join(root, "source-q.json"),
			],
			{ encoding: "utf8" },
		);
		assert.equal(dryRun.status, 0, dryRun.stderr);
		assert.equal(existsSync(join(targetRoot, "pi-antigravity.json.bak")), false);
		assert.equal(existsSync(join(targetRoot, "antigravity-quarantine.json")), false);

		const applyRun = spawnSync(
			"bun",
			[
				"scripts/prune-ineligible-accounts.ts",
				"--agent-dir",
				targetRoot,
				"--from-quarantine",
				join(root, "source-q.json"),
				"--apply",
			],
			{ encoding: "utf8" },
		);
		assert.equal(applyRun.status, 0, applyRun.stderr);
		assert.match(applyRun.stdout, /moved=1, before=2, after=1, quarantined_total=1/);
		assert.equal(existsSync(join(targetRoot, "pi-antigravity.json.bak")), true);
		assert.equal(existsSync(join(targetRoot, "antigravity-quarantine.json")), true);

		const listRun = spawnSync(
			"bun",
			["scripts/prune-ineligible-accounts.ts", "--agent-dir", targetRoot, "--list"],
			{ encoding: "utf8" },
		);
		assert.equal(listRun.status, 0, listRun.stderr);
		assert(!listRun.stdout.includes("fake-refresh"));
		assert(!listRun.stdout.includes("fake-access"));

		const restoreRun = spawnSync(
			"bun",
			[
				"scripts/prune-ineligible-accounts.ts",
				"--agent-dir",
				targetRoot,
				"--restore",
				targetA2.accountId,
			],
			{ encoding: "utf8" },
		);
		assert.equal(restoreRun.status, 0, restoreRun.stderr);
		assert(!restoreRun.stdout.includes("fake-refresh"));
		assert(!restoreRun.stdout.includes("fake-access"));
		process.env.PI_CODING_AGENT_DIR = targetRoot;
		assert.equal(Object.keys(loadAccountStore().accounts).length, 2);
		assert.equal(listQuarantinedAccounts().length, 0);
	} finally {
		rmSync(targetRoot, { recursive: true, force: true });
	}
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
}
console.log("PASS quarantine store, restore, token redaction, and prune CLI");
