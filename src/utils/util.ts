import { createHash } from "node:crypto";
import { getModelEnum } from "../models/models.js";

export function antigravityEnv(name: string): string | undefined {
  return process.env[`ANTIGRAVITY_${name}`] || process.env[`NOAGY_${name}`];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function sanitizeText(text: unknown): string {
  return String(text ?? "").replace(/[\uD800-\uDFFF]/g, "\uFFFD");
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function nowRequestId(): string {
  return antigravityRequestEnvelope("unknown", false).requestId;
}

/** Deterministic RFC 4122 v5 UUID from seed (survives restarts for the same session seed). */
export function stableUuid(seed: string): string {
  const bytes = createHash("sha1").update(seed).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Deterministic signed 64-bit integer string from seed. */
export function stableSessionId(seed: string): string {
  const bytes = createHash("sha256").update(seed).digest();
  return String(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true));
}

function isInt64String(value: string): boolean {
  if (!/^-?\d{1,20}$/.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return BigInt.asIntN(64, parsed) === parsed;
  } catch {
    return false;
  }
}

export function resolveSessionId(rawSessionId: string | undefined, fallbackSeed: string): string {
  const trimmed = rawSessionId?.trim();
  if (trimmed) {
    return isInt64String(trimmed) ? trimmed : stableSessionId(`antigravity:session:${trimmed}`);
  }
  return stableSessionId(`antigravity:session:${fallbackSeed}`);
}

export type AntigravityEnvelopeOptions = {
  isClaude?: boolean;
  isNonGemini?: boolean;
  step?: number;
  lastStepIndex?: string;
  requestIndex?: number;
  userTurnIndex?: number;
  trajectoryId?: string;
  cascadeId?: string;
  conversationId?: string;
  sessionId?: string;
  lastExecutionId?: string;
};

const sessionTrajectoryMap = new Map<
  string,
  { cascadeId: string; conversationId: string; trajectoryId: string; sessionId: string }
>();

/** Stable cascadeId/conversationId, trajectoryId, and signed int64 sessionId within a session. */
export function resolveSessionTrajectory(
  context?: {
    messages?: Array<{ role?: string; timestamp?: number; content?: unknown }>;
  },
  sessionId?: string,
): { cascadeId: string; conversationId: string; trajectoryId: string; sessionId: string } {
  if (sessionId?.trim()) {
    const seed = `session:${sessionId.trim()}`;
    let entry = sessionTrajectoryMap.get(seed);
    if (!entry) {
      const cascadeId = stableUuid(`antigravity:conv:${seed}`);
      entry = {
        cascadeId,
        conversationId: cascadeId,
        trajectoryId: stableUuid(`antigravity:traj:${seed}`),
        sessionId: resolveSessionId(sessionId, cascadeId),
      };
      sessionTrajectoryMap.set(seed, entry);
      if (sessionTrajectoryMap.size > 64) {
        const oldestKey = sessionTrajectoryMap.keys().next().value;
        if (oldestKey !== undefined) sessionTrajectoryMap.delete(oldestKey);
      }
    }
    return entry;
  }

  const firstMsg =
    context?.messages?.find((message) => message.role && message.role !== "system") ??
    context?.messages?.[0];
  if (!firstMsg) {
    const cascadeId = crypto.randomUUID();
    return {
      cascadeId,
      conversationId: cascadeId,
      trajectoryId: crypto.randomUUID(),
      sessionId: resolveSessionId(undefined, cascadeId),
    };
  }
  const contentSeed =
    typeof firstMsg.content === "string"
      ? firstMsg.content.slice(0, 64)
      : Array.isArray(firstMsg.content)
        ? JSON.stringify(firstMsg.content[0] ?? "").slice(0, 64)
        : "";
  const seed = `${firstMsg.role || "user"}:${firstMsg.timestamp || ""}:${contentSeed}`;
  let entry = sessionTrajectoryMap.get(seed);
  if (!entry) {
    const cascadeId = stableUuid(`antigravity:conv:${seed}`);
    entry = {
      cascadeId,
      conversationId: cascadeId,
      trajectoryId: stableUuid(`antigravity:traj:${seed}`),
      sessionId: resolveSessionId(undefined, cascadeId),
    };
    sessionTrajectoryMap.set(seed, entry);
    if (sessionTrajectoryMap.size > 64) {
      const oldestKey = sessionTrajectoryMap.keys().next().value;
      if (oldestKey !== undefined) sessionTrajectoryMap.delete(oldestKey);
    }
  }
  return entry;
}

export function clearSessionTrajectoryMap(): void {
  sessionTrajectoryMap.clear();
}

export function antigravityRequestEnvelope(
  wireModelId: string,
  optionsOrIsClaude: boolean | AntigravityEnvelopeOptions = false,
): {
  requestId: string;
  sessionId: string;
  labels: Record<string, string>;
  cascadeId: string;
  trajectoryId: string;
} {
  const options: AntigravityEnvelopeOptions =
    typeof optionsOrIsClaude === "boolean" ? { isClaude: optionsOrIsClaude } : optionsOrIsClaude;

  const isClaude = Boolean(options.isClaude);
  const isNonGemini = Boolean(options.isNonGemini || isClaude);
  const step = Math.max(1, options.step ?? 1);
  const lastStepIndex = options.lastStepIndex ?? String(Math.max(0, step - 1));
  const requestIndex = options.requestIndex ?? options.userTurnIndex ?? Math.max(0, step - 1);
  const cascadeId = options.cascadeId || options.conversationId || crypto.randomUUID();
  const trajectoryId = options.trajectoryId || crypto.randomUUID();
  const sessionId = options.sessionId
    ? resolveSessionId(options.sessionId, cascadeId)
    : (() => {
        const bytes = crypto.getRandomValues(new Uint8Array(8));
        return String(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true));
      })();

  const claudeLabel = isClaude ? "true" : "false";
  const nonGeminiLabel = isNonGemini ? "true" : "false";
  const modelEnum = getModelEnum(wireModelId);

  // Exact 10 agy 1.5.28 CLI labels in alphabetical key order.
  const labels: Record<string, string> = {
    cascade_id: cascadeId,
    last_step_index: lastStepIndex,
    ...(modelEnum ? { model_enum: modelEnum } : {}),
    request_id: `${trajectoryId}-${requestIndex}`,
    root_cascade_id: cascadeId,
    trajectory_id: trajectoryId,
    trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI",
    used_claude: claudeLabel,
    used_claude_conservative: claudeLabel,
    used_non_gemini_model: nonGeminiLabel,
  };

  return {
    requestId: `agent/${cascadeId}/${Date.now()}/${trajectoryId}/${step}`,
    sessionId,
    labels,
    cascadeId,
    trajectoryId,
  };
}
