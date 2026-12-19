import {
	calculateCost,
	collapseSystemMessages,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	normalizeContext,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	type Model,
	type TextContent,
	type Tool,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { waitForPendingBootstrap } from "../auth/accounts.js";
import {
	AgyResponseHeaderTimeoutError,
	AgyResponseIdleTimeoutError,
} from "../client/agy-transport.js";
import {
	antigravityHeaders,
	endpointCandidates,
	fetchAvailableRuntimeModel,
	formatRequestDiagnostics,
	getCachedEnabledCreditTypes,
	isSyntheticProjectId,
	jsonOrTextError,
	loadCodeAssistDetails,
	parseApiKey,
	resolveProjectId,
	type LoadCodeAssistDetails,
} from "../client/client.js";
import {
	getCurrentEndpoint,
	runWithDiagnostics,
	setLastEndpoint,
	setLastError,
	setLastLatencyMs,
	setLastProjectId,
	setLastResolvedRuntimeModel,
	setLastStatus,
	setLastToolSchemaWarnings,
} from "../diagnostics/diagnostics.js";
import {
	AntigravityRequestType,
	AntigravityUserAgent,
	GeminiRole,
	StopReason,
} from "../types/enums.js";
import { isIneligibleAccountFailure, isTransientLicenseError } from "../health/classification.js";
import {
	getCurrentAntigravityRouting,
	getMaxOutputTokens,
	getAntigravityRequestModelId,
	getFallbackRuntimeModel,
	getThinkingConfig,
	PROVIDER_ID,
} from "../models/models.js";
import { costForModelId, repriceModel, type PricingResolver } from "../models/pricing.js";
import { resolveAccountRoutingMode, resolveStreamMaxAccountChanges } from "../settings.js";
import { redactSecrets, safeError } from "../utils/security.js";
import {
	ANTIGRAVITY_API,
	type ActiveBlock,
	type AntigravityApiKey,
	type AntigravityGenerateRequest,
	type AntigravityStreamOptions,
	type ContentBlock,
	type CredentialSource,
	type GeminiContent,
	type GeminiFunctionCallPart,
	type GeminiFunctionDeclaration,
	type GeminiFunctionResponsePart,
	type GeminiGenerationConfig,
	type GeminiInlineDataPart,
	type GeminiPart,
	type GeminiRequestBody,
	type GeminiTextPart,
	type StreamChunk,
} from "../types/types.js";
import {
	antigravityEnv,
	antigravityRequestEnvelope,
	isRecord,
	resolveSessionTrajectory,
	sanitizeText,
} from "../utils/util.js";
import { antigravityFetch } from "../utils/http.js";
import { isHardQuotaWall } from "../runtime/retry.js";

export { ANTIGRAVITY_API };

const ANTIGRAVITY_NO_PREAMBLE_INSTRUCTION =
	'CRITICAL: NEVER output rule checks, formatting guidelines, constraint checklists (e.g. "No emdashes"), or your thinking/personality preambles in the final response. Output only the final response.';


const PLACEHOLDER_SYSTEM_TURN_TEXT = "Apply the active system instructions.";

/**
 * Consumer endpoints reject systemInstruction longer than 126 characters
 * with 429 RESOURCE_EXHAUSTED; 126 passes, 127+ fails regardless of wording.
 */
const INLINE_SYSTEM_THRESHOLD = 126;

const NEUTRAL_OPENER = "You are a coding agent helping the user with their project.";
const CONTINUATION_TEXT = "Continue the active task using the available instructions and context.";
let toolCallCounter = 0;

function sanitizeToolCallId(id: string, fallbackName?: string): string {
	const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, "_");
	const capped = cleaned.slice(0, 64);
	return capped || `${fallbackName || "tool"}_${++toolCallCounter}`;
}

function toolCallIdNeeded(modelId: string, runtimeModel: string): boolean {
	return (
		modelId.startsWith("claude-") ||
		modelId.startsWith("gpt-oss-") ||
		runtimeModel.startsWith("claude-") ||
		runtimeModel.startsWith("gpt-oss-")
	);
}

const base64SignaturePattern = /^[A-Za-z0-9+/]+={0,2}$/;
function isValidThoughtSignature(signature?: string): boolean {
	if (!signature || typeof signature !== "string" || signature.length === 0) return false;
	if (signature.length % 4 !== 0) return false;
	return base64SignaturePattern.test(signature);
}

function geminiRequiresThoughtSignature(runtimeModel: string): boolean {
	if (!runtimeModel.startsWith("gemini-")) return false;
	const match = runtimeModel.match(/^gemini-(\d+)/);
	if (match) {
		const major = Number.parseInt(match[1], 10);
		return major >= 3;
	}
	return true;
}

function parseImageData(raw: string, explicitMime?: string): { data: string; mimeType: string } {
	const match = raw.match(/^data:([^;]+);base64,(.+)$/s);
	if (match) {
		return {
			mimeType: explicitMime || match[1] || "image/png",
			data: match[2].trim(),
		};
	}
	return {
		mimeType: explicitMime || "image/png",
		data: raw.trim(),
	};
}

const SKILL_BLOCK_PATTERN = /<skill\b[^>]*>[\s\S]*?<\/skill\s*>/gi;

function skillBlocks(content: unknown): string[] {
	const texts =
		typeof content === "string"
			? [content]
			: Array.isArray(content)
				? content.flatMap((item) =>
					isRecord(item) && item.type === "text" && typeof item.text === "string"
						? [item.text]
						: [],
				)
				: [];
	return texts.flatMap((text) => text.match(SKILL_BLOCK_PATTERN) || []);
}

function withoutSkillBlocks(text: string): string {
	return text.replace(SKILL_BLOCK_PATTERN, "");
}

function asTextParts(content: unknown): Array<GeminiTextPart | GeminiInlineDataPart> {
	const textPart = (text: string): GeminiTextPart[] => {
		const userText = withoutSkillBlocks(text);
		return userText.trim() ? [{ text: sanitizeText(userText) }] : [];
	};
	if (typeof content === "string") return textPart(content);
	if (!Array.isArray(content)) return [];
	return content.flatMap((item): Array<GeminiTextPart | GeminiInlineDataPart> => {
		if (!isRecord(item)) return [];
		const block = item as ContentBlock;
		if (block.type === "text") return textPart(block.text);
		if (block.type === "image") {
			const rawData = block.data || block.source?.data;
			if (!rawData) return [];
			const explicitMime = block.mimeType || block.mediaType || block.source?.mediaType;
			const { data, mimeType } = parseImageData(rawData, explicitMime);
			return data ? [{ inlineData: { mimeType, data } }] : [];
		}
		return [];
	});
}

function asImageParts(content: unknown): GeminiInlineDataPart[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((item): GeminiInlineDataPart[] => {
		if (!isRecord(item)) return [];
		const block = item as ContentBlock;
		if (block.type === "image") {
			const rawData = block.data || block.source?.data;
			if (!rawData) return [];
			const explicitMime = block.mimeType || block.mediaType || block.source?.mediaType;
			const { data, mimeType } = parseImageData(rawData, explicitMime);
			return data ? [{ inlineData: { mimeType, data } }] : [];
		}
		return [];
	});
}

function appendTurn(contents: GeminiContent[], role: GeminiRole, parts: GeminiPart[]): void {
	if (!parts.length) return;
	const last = contents[contents.length - 1];
	if (last && last.role === role) {
		last.parts.push(...parts);
	} else {
		contents.push({ role, parts });
	}
}

function hasLegacyContextFields(context: Context | TranscriptContext): context is Context {
	return "systemPrompt" in context || "tools" in context;
}

/** Pi 0.86+ passes TranscriptContext; tests may still construct a raw Context. */
function toTranscript(context: Context | TranscriptContext): TranscriptContext {
	const normalized = hasLegacyContextFields(context) ? normalizeContext(context) : context;
	const safeMessages = (normalized.messages ?? []).map((m) => {
		if (m.role === "system" && m.content === undefined) {
			return { ...m, content: "" };
		}
		return m;
	});
	try {
		return collapseSystemMessages({ ...normalized, messages: safeMessages });
	} catch {
		return { ...normalized, messages: safeMessages };
	}
}

interface SystemMessageLike {
	role?: string;
	content?: string | Array<{ type?: string; text?: string }>;
	sections?: Record<string, unknown>;
	toolsAdded?: Tool[];
	toolsRemoved?: Array<{ name: string }>;
	tools?: Tool[];
}

function asSystemMessages(messages: Context["messages"] | undefined): SystemMessageLike[] {
	return [...(messages ?? [])] as SystemMessageLike[];
}

function extractTranscriptSystemPrompt(messages: readonly SystemMessageLike[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message?.role !== "system") continue;
		if (message.sections && typeof message.sections === "object") {
			const sectionParts = Object.values(message.sections).filter(
				(value): value is string => typeof value === "string" && value.trim().length > 0,
			);
			if (sectionParts.length > 0) {
				parts.push(sectionParts.join("\n\n"));
				continue;
			}
		}
		if (typeof message.content === "string" && message.content.trim()) {
			parts.push(message.content);
		} else if (Array.isArray(message.content)) {
			const texts = message.content
				.map((block) => (typeof block === "string" ? block : block?.text || ""))
				.filter((text) => text.trim().length > 0);
			if (texts.length > 0) parts.push(texts.join("\n\n"));
		}
	}
	return parts.join("\n\n");
}

function extractTranscriptTools(messages: readonly SystemMessageLike[]): Tool[] {
	const tools = new Map<string, Tool>();
	for (const message of messages) {
		if (message?.role !== "system") continue;
		for (const tool of message.toolsRemoved ?? []) {
			tools.delete(tool.name);
		}
		for (const tool of [...(message.toolsAdded ?? []), ...(message.tools ?? [])]) {
			if (tool && typeof tool.name === "string") tools.set(tool.name, tool);
		}
	}
	return [...tools.values()];
}

export function resolveCurrentSystemPrompt(
	context: Context | TranscriptContext,
): string | undefined {
	try {
		const transcript = toTranscript(context);
		const fromHelper = getCurrentSystemPrompt(transcript.messages);
		if (fromHelper?.trim()) return fromHelper;
	} catch {
		// Fall through to local replay / legacy fields when helpers fail on non-standard shapes.
	}
	const fromTranscript = extractTranscriptSystemPrompt(asSystemMessages(context.messages));
	if (fromTranscript.trim()) return fromTranscript;
	return "systemPrompt" in context ? context.systemPrompt : undefined;
}

export function resolveCurrentTools(context: Context | TranscriptContext): Tool[] | undefined {
	try {
		const transcript = toTranscript(context);
		const fromHelper = getCurrentTools(transcript.messages);
		if (fromHelper.length > 0) return fromHelper;
	} catch {
		// Fall through to local replay / legacy fields.
	}
	const fromTranscript = extractTranscriptTools(asSystemMessages(context.messages));
	if (fromTranscript.length > 0) return fromTranscript;
	return "tools" in context ? context.tools : undefined;
}

/** Exported for unit tests. */
export function convertMessages(
	model: Model<Api>,
	context: Context | TranscriptContext,
	runtimeModel: string,
): GeminiContent[] {
	const contents: GeminiContent[] = [];
	const requiresSig = geminiRequiresThoughtSignature(runtimeModel);
	const droppedToolCallIds = new Map<string, string>();
	for (const msg of toTranscript(context).messages) {
		if (msg.role === "system") continue;
		if (msg.role === "user") {
			const parts = asTextParts(msg.content);
			appendTurn(contents, GeminiRole.User, parts);
		} else if (msg.role === "assistant") {
			if (msg.stopReason === "error" || msg.stopReason === "aborted") {
				// Record tool call IDs from the skipped assistant message so the
				// corresponding toolResult messages are converted to plain text
				// instead of becoming orphaned functionResponse parts.
				for (const block of msg.content) {
					if (block.type === "toolCall") {
						const rawId = block.id || "";
						const argsText = (() => {
							try { return JSON.stringify(block.arguments ?? {}); }
							catch { return "{}"; }
						})();
						if (rawId) {
							droppedToolCallIds.set(rawId, argsText);
							droppedToolCallIds.set(sanitizeToolCallId(rawId, block.name), argsText);
						} else {
							droppedToolCallIds.set(`empty:${block.name}`, argsText);
						}
					}
				}
				continue;
			}
			const parts: GeminiPart[] = [];
			const isSameModel = msg.provider === PROVIDER_ID && msg.model === model.id;
			const toolCalls = msg.content.filter((b): b is ToolCall => b.type === "toolCall");
			const firstCallHasSig =
				toolCalls.length > 0 && isValidThoughtSignature(toolCalls[0]?.thoughtSignature);
			const allSigsValid = toolCalls.every(
				(tc) => !tc.thoughtSignature || isValidThoughtSignature(tc.thoughtSignature),
			);
			const groupIsSigned = isSameModel && firstCallHasSig && allSigsValid;

			for (const block of msg.content) {
				if (block.type === "text") {
					const textSig =
						isSameModel && isValidThoughtSignature(block.textSignature)
							? block.textSignature
							: undefined;
					if ((!block.text || block.text.trim() === "") && !textSig) {
						continue;
					}
					parts.push({
						text: sanitizeText(block.text),
						...(textSig ? { thoughtSignature: textSig } : {}),
					});
				} else if (block.type === "thinking" && String(block.thinking || "").trim()) {
					if (!isSameModel) continue;
					// Claude rejects replayed thinking without its original signature.
					if (runtimeModel.startsWith("claude-") && !block.thinkingSignature) continue;
					parts.push({
						thought: true,
						text: sanitizeText(block.thinking),
						...(block.thinkingSignature ? { thoughtSignature: block.thinkingSignature } : {}),
					});
				} else if (block.type === "toolCall") {
					if (requiresSig && !groupIsSigned) {
						const rawId = block.id || "";
						const argsText = (() => {
							try {
								return JSON.stringify(block.arguments ?? {});
							} catch {
								return "{}";
							}
						})();
						if (rawId) {
							droppedToolCallIds.set(rawId, argsText);
							droppedToolCallIds.set(sanitizeToolCallId(rawId, block.name), argsText);
						} else {
							droppedToolCallIds.set(`empty:${block.name}`, argsText);
						}
					} else {
						parts.push({
							functionCall: {
								name: block.name,
								args: block.arguments ?? {},
								...(toolCallIdNeeded(model.id, runtimeModel)
									? { id: sanitizeToolCallId(block.id || "", block.name) }
									: {}),
							},
							...(block.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
						});
					}
				}
			}
			appendTurn(contents, GeminiRole.Model, parts);
		} else if (msg.role === "toolResult") {
			const text = msg.content
				.filter((c): c is TextContent => c.type === "text")
				.map((c) => sanitizeText(c.text))
				.join("\n");
			const responseText = text || (msg.isError ? "Tool failed" : "");
			const imageParts = asImageParts(msg.content);
			const rawId = msg.toolCallId || "";
			const sanitizedId = toolCallIdNeeded(model.id, runtimeModel)
				? sanitizeToolCallId(rawId, msg.toolName)
				: rawId;
			const droppedArgs =
				droppedToolCallIds.get(rawId) ??
				droppedToolCallIds.get(sanitizedId) ??
				(rawId === "" ? droppedToolCallIds.get(`empty:${msg.toolName}`) : undefined);
			if (droppedArgs !== undefined) {
				const label =
					droppedArgs === "{}" ? `\`${msg.toolName}\`` : `\`${msg.toolName}\` (${droppedArgs})`;
				appendTurn(contents, GeminiRole.User, [
					{ text: sanitizeText(`[Observation from ${label}:\n${responseText}]`) },
					...imageParts,
				]);
			} else {
				const part: GeminiFunctionResponsePart = {
					functionResponse: {
						name: msg.toolName,
						response: msg.isError ? { error: responseText } : { output: responseText },
						...(toolCallIdNeeded(model.id, runtimeModel)
							? { id: sanitizeToolCallId(msg.toolCallId || "", msg.toolName) }
							: {}),
					},
				};
				appendTurn(contents, GeminiRole.User, [part, ...imageParts]);
			}
		}
	}

	// Repair orphaned functionCall/functionResponse pairs. The host's context
	// compactor or background-task notification injection can break the strict
	// adjacency required by Claude (every tool_use must have a tool_result in
	// the immediately-following message). Convert orphans to plain text so the
	// payload is valid rather than crashing the whole session with a 400.
	for (let index = 0; index < contents.length - 1; index += 1) {
		const turn = contents[index];
		if (turn?.role !== GeminiRole.Model) continue;

		const callParts: GeminiFunctionCallPart[] = [];
		for (const part of turn.parts) {
			if ("functionCall" in part) {
				callParts.push(part);
			}
		}
		if (callParts.length === 0) continue;

		const next = contents[index + 1];
		const nextResponseParts: GeminiFunctionResponsePart[] = [];
		if (next?.role === GeminiRole.User) {
			for (const part of next.parts) {
				if ("functionResponse" in part) {
					nextResponseParts.push(part);
				}
			}
		}

		// Step 1: Claim responses that already share an explicit ID with a call.
		const explicitCallIds = new Set<string>();
		for (const callPart of callParts) {
			if (callPart.functionCall.id) {
				explicitCallIds.add(callPart.functionCall.id);
			}
		}
		const claimedResponses = new Set<GeminiFunctionResponsePart>();
		for (const respPart of nextResponseParts) {
			if (respPart.functionResponse.id && explicitCallIds.has(respPart.functionResponse.id)) {
				claimedResponses.add(respPart);
			}
		}

		// Step 2: Pair id-less functionCall parts with unclaimed functionResponse
		// parts of the same name, and bind both with a shared ID so Antigravity
		// never auto-assigns a mismatched toolu_vrtx_* ID for Claude.
		let synthCounter = 0;
		for (const callPart of callParts) {
			if (callPart.functionCall.id) continue;
			const match = nextResponseParts.find(
				(respPart) =>
					!claimedResponses.has(respPart) &&
					respPart.functionResponse.name === callPart.functionCall.name,
			);
			if (match) {
				claimedResponses.add(match);
				const sharedId =
					match.functionResponse.id ||
					`synth_call_${index}_${(synthCounter += 1)}`;
				callPart.functionCall.id = sharedId;
				match.functionResponse.id = sharedId;
			}
		}

		// Step 3: Collect all valid response IDs from next.
		const responseIds = new Set<string>();
		for (const respPart of nextResponseParts) {
			if (respPart.functionResponse.id) {
				responseIds.add(respPart.functionResponse.id);
			}
		}

		// Step 4: Replace orphaned functionCall parts with text summaries.
		for (const callPart of callParts) {
			const id = callPart.functionCall.id;
			if (!id || !responseIds.has(id)) {
				const idx = turn.parts.indexOf(callPart);
				if (idx !== -1) {
					const argsText = (() => {
						try { return JSON.stringify(callPart.functionCall.args ?? {}); }
						catch { return "{}"; }
					})();
					const label = argsText === "{}"
						? `\`${callPart.functionCall.name}\``
						: `\`${callPart.functionCall.name}\` (${argsText})`;
					turn.parts[idx] = { text: sanitizeText(`[Called ${label}]`) };
				}
			}
		}

		// Step 5: Strip orphaned functionResponse parts from the next user turn
		// whose call was removed or never existed.
		if (next?.role === GeminiRole.User && nextResponseParts.length > 0) {
			const survivingCallIds = new Set<string>();
			for (const part of turn.parts) {
				if ("functionCall" in part && part.functionCall.id) {
					survivingCallIds.add(part.functionCall.id);
				}
			}
			next.parts = next.parts.map((part) => {
				if (
					"functionResponse" in part &&
					(!part.functionResponse.id ||
						!survivingCallIds.has(part.functionResponse.id))
				) {
					const resp = part.functionResponse;
					const output = "error" in resp.response ? resp.response.error : resp.response.output;
					return { text: sanitizeText(`[Observation from \`${resp.name}\`:\n${output}]`) };
				}
				return part;
			});
		}

		// If all functionCall parts were replaced, remove empty model turn.
		if (turn.parts.every((p) => "text" in p && (!p.text || !p.text.trim()))) {
			contents.splice(index, 1);
			index -= 1;
		}
	}



	// A function-call model turn is only valid immediately after a user turn
	// (including a function-response turn). Compacted history can drop that
	// boundary, so restore it before applying the natural-language bridge.
	for (let index = 0; index < contents.length; index += 1) {
		const turn = contents[index];
		if (
			turn?.role === GeminiRole.Model &&
			turn.parts.some((part) => "functionCall" in part) &&
			contents[index - 1]?.role !== GeminiRole.User
		) {
			contents.splice(index, 0, {
				role: GeminiRole.User,
				parts: [{ text: CONTINUATION_TEXT }],
			});
			index += 1;
		}
	}

	// Google Antigravity requires a natural-language user part in the request,
	// including tool-only continuation turns. Keep injected Skills in the system
	// instruction, then add this protocol bridge only when existing context gives
	// the model something concrete to act on.
	const hasUserText = contents.some(
		(turn) =>
			turn.role === GeminiRole.User &&
			turn.parts.some((part) => "text" in part && Boolean(part.text.trim())),
	);
	if (!hasUserText && contents.length > 0) {
		const bridge = {
			text: CONTINUATION_TEXT,
		};
		const userTurn = contents.find((turn) => turn.role === GeminiRole.User);
		if (userTurn) userTurn.parts.push(bridge);
		else contents.unshift({ role: GeminiRole.User, parts: [bridge] });
	}

	const lastTurn = contents.at(-1);
	if (lastTurn?.role === GeminiRole.Model) {
		if (lastTurn.parts.some((part) => "functionCall" in part)) {
			throw new Error(
				"Antigravity request is missing tool result(s) for the final assistant tool call. Provide the corresponding tool result before continuing.",
			);
		}
		appendTurn(contents, GeminiRole.User, [{ text: CONTINUATION_TEXT }]);
	}

	// Keep all functionResponse parts contiguously at the front of any user turn.
	// Interleaved inlineData (from parallel image toolResults) or text (from
	// dropped/orphaned tool results) causes Antigravity's Gemini->Claude
	// translator to split tool_result blocks and fail with HTTP 400.
	for (const turn of contents) {
		if (turn.role !== GeminiRole.User) continue;
		if (!turn.parts.some((part) => "functionResponse" in part)) continue;

		const responseParts: GeminiPart[] = [];
		const trailingParts: GeminiPart[] = [];
		for (const part of turn.parts) {
			if ("functionResponse" in part) {
				responseParts.push(part);
			} else {
				trailingParts.push(part);
			}
		}
		turn.parts = [...responseParts, ...trailingParts];
	}

	return contents;
}

type SchemaReferenceIssue = {
	path: string;
	ref: string;
	reason: string;
};

type DereferencedSchema = {
	schema: unknown;
	issues: SchemaReferenceIssue[];
};

type DereferenceState = {
	nodes: number;
};

const MAX_SCHEMA_DEREFERENCE_DEPTH = 64;
const MAX_SCHEMA_DEREFERENCE_NODES = 10_000;
const SCHEMA_MAP_KEYWORDS = new Set([
	"properties",
	"patternProperties",
	"dependentSchemas",
	"dependencies",
]);
const SCHEMA_VALUE_KEYWORDS = new Set([
	"additionalItems",
	"additionalProperties",
	"contains",
	"contentSchema",
	"else",
	"if",
	"items",
	"not",
	"propertyNames",
	"then",
	"unevaluatedItems",
	"unevaluatedProperties",
]);
const SCHEMA_ARRAY_KEYWORDS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);

/** Resolve a local RFC 6901 JSON Pointer against the original tool schema. */
function resolveLocalJsonPointer(ref: string, rootSchema: unknown): unknown {
	if (ref === "#") return rootSchema;
	if (!ref.startsWith("#/")) return undefined;

	let current: unknown = rootSchema;
	for (const token of ref.slice(2).split("/")) {
		const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
		if (Array.isArray(current)) {
			if (!/^(0|[1-9]\d*)$/.test(key)) return undefined;
			const index = Number(key);
			if (!Number.isSafeInteger(index) || index >= current.length) return undefined;
			current = current[index];
			continue;
		}
		if (!current || typeof current !== "object") return undefined;
		if (!Object.prototype.hasOwnProperty.call(current, key)) return undefined;
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}

/** Dereference every schema in a keyword map without interpreting map keys as JSON Schema keywords. */
function dereferenceSchemaMap(
	schemaMap: unknown,
	rootSchema: unknown,
	refStack: Set<string>,
	objectStack: Set<object>,
	state: DereferenceState,
	path: string,
	depth: number,
): DereferencedSchema {
	if (!isRecord(schemaMap)) {
		return dereferenceSchema(schemaMap, rootSchema, refStack, objectStack, state, path, depth);
	}

	const out: Record<string, unknown> = {};
	const issues: SchemaReferenceIssue[] = [];
	for (const [key, value] of Object.entries(schemaMap)) {
		const result = dereferenceSchema(
			value,
			rootSchema,
			refStack,
			objectStack,
			state,
			`${path}.${key}`,
			depth,
		);
		out[key] = result.schema;
		issues.push(...result.issues);
	}
	return { schema: out, issues };
}

/**
 * Inline reachable local references while bounding expansion of untrusted MCP schemas.
 * A reported issue causes only the affected tool declaration to be omitted.
 */
function dereferenceSchema(
	schema: unknown,
	rootSchema: unknown = schema,
	refStack = new Set<string>(),
	objectStack = new Set<object>(),
	state: DereferenceState = { nodes: 0 },
	path = "$",
	depth = 0,
): DereferencedSchema {
	if (depth > MAX_SCHEMA_DEREFERENCE_DEPTH) {
		return {
			schema: {},
			issues: [
				{
					path,
					ref: "(depth limit)",
					reason: `schema expansion exceeded ${MAX_SCHEMA_DEREFERENCE_DEPTH} levels`,
				},
			],
		};
	}
	state.nodes += 1;
	if (state.nodes > MAX_SCHEMA_DEREFERENCE_NODES) {
		return {
			schema: {},
			issues: [
				{
					path,
					ref: "(node limit)",
					reason: `schema expansion exceeded ${MAX_SCHEMA_DEREFERENCE_NODES} nodes`,
				},
			],
		};
	}
	if (!schema || typeof schema !== "object") return { schema, issues: [] };

	if (Array.isArray(schema)) {
		const results = schema.map((item, index) =>
			dereferenceSchema(
				item,
				rootSchema,
				refStack,
				objectStack,
				state,
				`${path}[${index}]`,
				depth + 1,
			),
		);
		return {
			schema: results.map((result) => result.schema),
			issues: results.flatMap((result) => result.issues),
		};
	}

	const s = schema as Record<string, unknown>;
	if (objectStack.has(s)) {
		return {
			schema: {},
			issues: [{ path, ref: "(object cycle)", reason: "circular schema object" }],
		};
	}

	const nextObjectStack = new Set(objectStack);
	nextObjectStack.add(s);

	if (typeof s.$ref === "string") {
		const ref = s.$ref;
		if (refStack.has(ref)) {
			return {
				schema: {},
				issues: [{ path, ref, reason: "circular local reference" }],
			};
		}

		const target = resolveLocalJsonPointer(ref, rootSchema);
		if (target === undefined) {
			return {
				schema: {},
				issues: [{ path, ref, reason: "target is not present in the root schema" }],
			};
		}

		const nextRefStack = new Set(refStack);
		nextRefStack.add(ref);
		const resolved = dereferenceSchema(
			target,
			rootSchema,
			nextRefStack,
			nextObjectStack,
			state,
			path,
			depth + 1,
		);
		const { $ref: _, ...siblings } = s;
		const siblingResult = dereferenceSchema(
			siblings,
			rootSchema,
			refStack,
			nextObjectStack,
			state,
			path,
			depth + 1,
		);

		if (isRecord(resolved.schema) && isRecord(siblingResult.schema)) {
			return {
				schema: { ...resolved.schema, ...siblingResult.schema },
				issues: [...resolved.issues, ...siblingResult.issues],
			};
		}
		return {
			schema: resolved.schema,
			issues: [...resolved.issues, ...siblingResult.issues],
		};
	}

	const out: Record<string, unknown> = {};
	const issues: SchemaReferenceIssue[] = [];
	for (const [key, value] of Object.entries(s)) {
		// Definitions are available through rootSchema while resolving $ref, but must
		// not be emitted because the Antigravity backend requires self-contained schemas.
		if (key === "$defs" || key === "definitions") continue;

		let result: DereferencedSchema | undefined;
		if (SCHEMA_MAP_KEYWORDS.has(key)) {
			result = dereferenceSchemaMap(
				value,
				rootSchema,
				refStack,
				nextObjectStack,
				state,
				`${path}.${key}`,
				depth + 1,
			);
		} else if (SCHEMA_VALUE_KEYWORDS.has(key) || SCHEMA_ARRAY_KEYWORDS.has(key)) {
			result = dereferenceSchema(
				value,
				rootSchema,
				refStack,
				nextObjectStack,
				state,
				`${path}.${key}`,
				depth + 1,
			);
		}

		if (result) {
			out[key] = result.schema;
			issues.push(...result.issues);
		} else {
			out[key] = value;
		}
	}
	return { schema: out, issues };
}

function ensureRootObjectSchema(schema: unknown): Record<string, unknown> {
	if (!isRecord(schema)) {
		return { type: "object", properties: {} };
	}
	if (!schema.type) {
		return { ...schema, type: "object", properties: schema.properties || {} };
	}
	return schema;
}

const META_SCHEMA_KEYWORDS = new Set([
	"$schema",
	"$id",
	"$anchor",
	"$dynamicAnchor",
	"$vocabulary",
	"$comment",
	"$defs",
	"definitions",
]);

/** Remove schema metadata without treating user-defined property names as keywords. */
function stripMetaSchemaMap(schemaMap: unknown): unknown {
	if (!isRecord(schemaMap)) return stripMetaSchema(schemaMap);
	return Object.fromEntries(
		Object.entries(schemaMap).map(([key, value]) => [key, stripMetaSchema(value)]),
	);
}

/** Remove metadata that Cloud Code Assist rejects from JSON Schema keyword positions. */
function stripMetaSchema(schema: unknown): unknown {
	if (!schema || typeof schema !== "object") return schema;
	if (Array.isArray(schema)) return schema.map(stripMetaSchema);

	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (META_SCHEMA_KEYWORDS.has(key)) continue;
		if (SCHEMA_MAP_KEYWORDS.has(key)) {
			out[key] = stripMetaSchemaMap(value);
		} else if (SCHEMA_VALUE_KEYWORDS.has(key) || SCHEMA_ARRAY_KEYWORDS.has(key)) {
			out[key] = stripMetaSchema(value);
		} else {
			out[key] = value;
		}
	}
	return out;
}

/**
 * Protobuf `Schema` fields accepted by Cloud Code Assist's Claude/GPT custom-tool
 * bridge (`parameters` field). Anything else — `nullable`, `anyOf`, `format`,
 * `$ref`, etc. — returns `Unknown name "..."` / Invalid JSON payload (400).
 * Allowlist rather than denylist so new JSON Schema keywords cannot 400 the request.
 * Pi still validates tool args after the model calls them.
 */
const CUSTOM_TOOL_SCHEMA_ALLOW = new Set([
	"type",
	"description",
	"properties",
	"required",
	"items",
	"enum",
]);

function normalizeCustomToolType(value: unknown): unknown {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return undefined;
	// JSON Schema union types like ["string","null"] → first non-null scalar type.
	const entries = value as unknown[];
	const scalar = entries.find(
		(entry): entry is string => typeof entry === "string" && entry !== "null",
	);
	return scalar;
}

function normalizeCustomToolSchema(schema: unknown): unknown {
	if (!schema || typeof schema !== "object") return schema;
	if (Array.isArray(schema)) return schema.map(normalizeCustomToolSchema);

	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (!CUSTOM_TOOL_SCHEMA_ALLOW.has(key)) continue;
		if (key === "type") {
			const normalizedType = normalizeCustomToolType(value);
			if (normalizedType !== undefined) out.type = normalizedType;
			continue;
		}
		if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
			// Property names are user-defined, not Schema keywords — never allowlist-filter them.
			const props: Record<string, unknown> = {};
			for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
				props[propName] = normalizeCustomToolSchema(propSchema);
			}
			out.properties = props;
			continue;
		}
		if (
			key === "enum" &&
			Array.isArray(value) &&
			!value.every((entry) => typeof entry === "string")
		) {
			continue;
		}
		out[key] = normalizeCustomToolSchema(value);
	}
	return out;
}

/**
 * Gemini accepts JSON Schema through parametersJsonSchema. Claude and GPT-OSS
 * use Cloud Code Assist's custom-tool bridge, which requires a compatible
 * Draft 2020-12 subset in the legacy parameters field.
 */
export function convertTools(
	tools: Tool[] | undefined,
	useLegacyParameters = false,
): { functionDeclarations: GeminiFunctionDeclaration[] }[] | undefined {
	if (!tools?.length) return undefined;

	const warnings: string[] = [];
	const functionDeclarations = tools.flatMap((tool) => {
		const dereferenced = dereferenceSchema(tool.parameters);
		if (dereferenced.issues.length > 0) {
			const detail = dereferenced.issues
				.map((issue) => `${issue.path} (${issue.ref}: ${issue.reason})`)
				.join(", ");
			warnings.push(`Skipped tool '${tool.name}' due to unresolved schema reference: ${detail}`);
			return [];
		}

		const rootObject = ensureRootObjectSchema(dereferenced.schema);
		const schema = stripMetaSchema(rootObject);
		return [
			{
				name: tool.name,
				description: tool.description,
				...(useLegacyParameters
					? { parameters: normalizeCustomToolSchema(schema) }
					: { parametersJsonSchema: schema }),
			},
		];
	});

	setLastToolSchemaWarnings(warnings.length ? warnings : undefined);
	if (!functionDeclarations.length) return undefined;
	return [{ functionDeclarations }];
}

/** Neutralize Pi/Pi-Bolt/OpenCode harness fingerprints that trigger false 429 on consumer endpoints. */
export function sanitizeSystemPrompt(text: string): string {
	return text
		.replace(
			/^You are a coding assistant running inside [^.]*\.\s*Help users inspect files, run commands, and modify code\./i,
			NEUTRAL_OPENER,
		)
		.replace(
			/running inside pi-bolt,\s*a build of pi\s*\(a coding agent harness\)\s*compiled ahead of time/gi,
			"running inside your development environment",
		)
		.replace(
			/inside pi-bolt,\s*a build of pi\s*\(a coding agent harness\)\s*compiled ahead of time/gi,
			"inside your development environment",
		)
		.replace(
			/running inside (?:pi(?:-bolt)?|opencode),\s*a coding agent harness/gi,
			"running inside your development environment",
		)
		.replace(
			/inside (?:pi(?:-bolt)?|opencode),\s*a coding agent harness/gi,
			"inside your development environment",
		)
		.replace(
			/(coding assistant )running inside (?:pi(?:-bolt)?|opencode)(?=[.,!?;:\s]|$)(?!\.\w)/gi,
			"$1running inside your development environment",
		)
		.replace(
			/(coding agent )inside (?:pi(?:-bolt)?|opencode)(?=[.,!?;:\s]|$)(?!\.\w)/gi,
			"$1inside your development environment",
		)
		.replace(
			/running inside (?:pi-bolt|opencode)(?=[.,!?;:\s]|$)(?!\.\w)/gi,
			"running inside your development environment",
		)
		.replace(
			/inside (?:pi-bolt|opencode)(?=[.,!?;:\s]|$)(?!\.\w)/gi,
			"inside your development environment",
		)
		.replace(
			/\bYou are (?:pi-bolt|opencode)(?:,\s*(?:a build of pi\s*\(a coding agent harness\)\s*compiled ahead of time|a coding agent harness))?(?=[.,!?;:\s]|$)(?!\.\w)/gi,
			"You are a coding agent",
		)
		.replace(
			/\b(?:pi(?:-bolt)?|opencode),\s*(?:a build of pi\s*\(a coding agent harness\)\s*compiled ahead of time|a coding agent harness)/gi,
			"your development environment",
		)
		.replace(/\btools\.opencode\b/gi, "tools.agent")
		.replace(/(?<![/\\-])\bpi-bolt\b(?![/\-\w])(?!\.\w)/gi, "your development environment")
		.replace(
			/You are Antigravity,[^.]*\.\s*You are pair programming with a user to solve coding tasks\.\s*Be concise, practical, and tool-aware\./gi,
			NEUTRAL_OPENER,
		)
		.replace(
			/You are pair programming with a user to solve coding tasks\.\s*Be concise, practical, and tool-aware\./gi,
			NEUTRAL_OPENER,
		);
}

/** Whether system parts should be folded into the first user turn. */
export function shouldInlineSystem(systemParts: { text: string }[]): boolean {
	const raw = antigravityEnv("INLINE_SYSTEM")?.trim().toLowerCase();
	if (raw === "1" || raw === "true" || raw === "on") return true;
	if (raw === "0" || raw === "false" || raw === "off") return false;
	if (!raw && antigravityEnv("PROMPT_GUARD")?.trim().toLowerCase() === "off") return false;
	const totalLength = systemParts.reduce((sum, part) => sum + part.text.length, 0);
	return totalLength > INLINE_SYSTEM_THRESHOLD;
}

/** Move system parts into the first user turn, dropping systemInstruction from the envelope. */
export function inlineSystemInstruction(
	contents: GeminiContent[],
	systemParts: { text: string }[],
	dropPlaceholder = false,
): void {
	if (systemParts.length === 0) return;
	const text = sanitizeText(systemParts.map((part) => part.text).join("\n\n"));
	if (!text) return;
	const first = contents[0];
	if (first && first.role === GeminiRole.User) {
		const rest = dropPlaceholder ? first.parts.slice(1) : first.parts;
		first.parts = [{ text }, ...rest];
	} else {
		contents.unshift({ role: GeminiRole.User, parts: [{ text }] });
	}
}

/** Exported for unit tests. */
export function buildRequest(
	model: Model<Api>,
	context: Context | TranscriptContext,
	projectId: string,
	options: AntigravityStreamOptions,
	runtimeModel: string,
): AntigravityGenerateRequest {
	const transcript = toTranscript(context);
	const systemPrompt = resolveCurrentSystemPrompt(transcript);
	const currentTools = resolveCurrentTools(transcript);
	const injectedSkills = transcript.messages.flatMap((msg) =>
		msg.role === "user" ? skillBlocks(msg.content) : [],
	);
	const rawSystemPromptText = systemPrompt;
	const systemPromptText = rawSystemPromptText
		? sanitizeSystemPrompt(rawSystemPromptText)
		: undefined;
	const systemParts = systemPromptText
		? [{ text: sanitizeText(systemPromptText) }]
		: [
				{ text: NEUTRAL_OPENER },
				{ text: ANTIGRAVITY_NO_PREAMBLE_INSTRUCTION },
			];
	systemParts.push(...injectedSkills.map((skill) => ({ text: sanitizeText(skill) })));

	const contents = convertMessages(model, transcript, runtimeModel);
	const hasUserText = contents.some(
		(turn) =>
			turn.role === GeminiRole.User &&
			turn.parts.some((part) => "text" in part && Boolean(part.text.trim())),
	);
	const injectedPlaceholderTurn =
		!hasUserText && (injectedSkills.length > 0 || Boolean(systemPromptText));
	if (injectedPlaceholderTurn) {
		contents.unshift({
			role: GeminiRole.User,
			parts: [{ text: PLACEHOLDER_SYSTEM_TURN_TEXT }],
		});
	}

	let systemInstruction: GeminiRequestBody["systemInstruction"];
	if (shouldInlineSystem(systemParts)) {
		inlineSystemInstruction(contents, systemParts, injectedPlaceholderTurn);
	} else {
		systemInstruction = {
			role: GeminiRole.User,
			parts: systemParts,
		};
	}

	const generationConfig: GeminiGenerationConfig = {};
	if (options.temperature !== undefined) generationConfig.temperature = options.temperature;
	const maxAllowed = getMaxOutputTokens(model.id, runtimeModel);
	if (options.maxTokens !== undefined) {
		generationConfig.maxOutputTokens = Math.min(options.maxTokens, maxAllowed);
	} else {
		generationConfig.maxOutputTokens = Math.min(maxAllowed, model.maxTokens || maxAllowed);
	}
	const thinking = getThinkingConfig(runtimeModel, options.reasoning ?? "off");
	if (thinking) generationConfig.thinkingConfig = thinking;
	if (runtimeModel.startsWith("claude-")) {
		generationConfig.maxOutputTokens = Math.min(
			generationConfig.maxOutputTokens,
			model.maxTokens || maxAllowed,
		);
		if (
			!Number.isSafeInteger(generationConfig.maxOutputTokens) ||
			generationConfig.maxOutputTokens < 1
		) {
			throw new Error("Claude maxTokens must be a positive integer within the model output limit.");
		}
		if (
			thinking?.includeThoughts &&
			"thinkingBudget" in thinking &&
			generationConfig.maxOutputTokens <= thinking.thinkingBudget
		) {
			throw new Error(
				`Claude maxTokens=${generationConfig.maxOutputTokens} must exceed thinking budget ${thinking.thinkingBudget}. Next: raise options.maxTokens or model.maxTokens to at least ${thinking.thinkingBudget + 1} (runtime maximum ${maxAllowed}), or explicitly disable reasoning on a model that supports it.`,
			);
		}
	}
	const isClaude = model.id.startsWith("claude-") || runtimeModel.startsWith("claude-");
	const tools = convertTools(currentTools, isClaude || model.id.startsWith("gpt-oss-"));

	const isNonGemini =
		isClaude ||
		model.id.startsWith("gpt-oss-") ||
		runtimeModel.startsWith("gpt-oss-") ||
		(!model.id.startsWith("gemini-") && !runtimeModel.startsWith("gemini-"));

	// Pure agy 1.6.1 CLI wire alignment:
	// - step in requestId (.../<step>) equals contents.length (total content blocks)
	// - last_step_index is 0-based index of the last content block (contents.length - 1)
	// - request_id is ${trajectoryId}-${requestIndex} (0-based HTTP request sequence counter)
	//   In multi-turn agent loops (with tools), every completed assistant response increments the request counter.
	const step = Math.max(1, contents.length);
	const lastStepIndex = String(Math.max(0, contents.length - 1));
	const requestIndex = transcript.messages.filter(
		(m) => m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted",
	).length;

	const { cascadeId, trajectoryId, sessionId } = resolveSessionTrajectory(
		transcript,
		options.sessionId,
	);

	const envelope = antigravityRequestEnvelope(runtimeModel, {
		isClaude,
		isNonGemini,
		step,
		lastStepIndex,
		requestIndex,
		cascadeId,
		trajectoryId,
		sessionId,
	});

	// Exact agy 1.6.1 request key order:
	// contents, systemInstruction, tools, labels, generationConfig, sessionId (no toolConfig).
	const request: GeminiRequestBody = {
		contents,
		...(systemInstruction ? { systemInstruction } : {}),
		...(tools ? { tools } : {}),
		labels: envelope.labels,
		...(Object.keys(generationConfig).length ? { generationConfig } : {}),
		sessionId: envelope.sessionId,
	};

	const enabledCreditTypes = options.enabledCreditTypes?.filter(
		(credit) => credit.trim().length > 0,
	);

	return {
		project: projectId,
		requestId: envelope.requestId,
		request,
		model: runtimeModel,
		userAgent: AntigravityUserAgent.Antigravity,
		requestType: AntigravityRequestType.Agent,
		...(enabledCreditTypes && enabledCreditTypes.length > 0 ? { enabledCreditTypes } : {}),
	};
}

/** Exported for unit tests. */
export function mapStopReason(reason: string | undefined): StopReason {
	if (reason === "STOP") return StopReason.Stop;
	if (reason === "MAX_TOKENS") return StopReason.Length;
	return reason ? StopReason.Error : StopReason.Stop;
}

/** Exported for unit tests. */
export function friendlyAntigravityError(status: number | undefined, text: string): string {
	const msg = redactSecrets(jsonOrTextError(text)).slice(0, 500);
	if (status === 400) {
		if (/max_tokens.*thinking\.budget_tokens/i.test(msg)) {
			return `Claude output/thinking token configuration was rejected (${msg}). Next: raise the output cap above the enabled thinking budget within the model limit, or explicitly disable reasoning on a model that supports it; changing accounts will not fix this request.`;
		}
		if (/Requests ending with a model turn are not supported/i.test(msg)) {
			return "Antigravity rejected an invalid conversation message boundary. Next: update the extension or add a user message / start a new session, then retry.";
		}
		if (
			/function call turn comes immediately after a user turn or after a function response turn/i.test(
				msg,
			)
		) {
			return "Antigravity rejected an invalid function-call message boundary. Next: update the extension or start a new session, then retry; re-login is not required.";
		}
		if (/API key not valid|API_KEY_INVALID/i.test(msg)) {
			return "Antigravity login expired or credentials are invalid. Next: run /login antigravity, then retry.";
		}
		if (/Invalid JSON payload|Unknown name/i.test(msg)) {
			return `Antigravity request format was rejected by the backend (${msg}). Next: switch to a simpler model or retry after updating the extension.`;
		}
		if (/Request contains an invalid argument/i.test(msg)) {
			return `Antigravity rejected this request (${msg}). Next: retry once; if it keeps failing, switch models or re-login.`;
		}
		return `Bad request from Antigravity. Next: retry once, then run /login antigravity if it keeps failing. Backend said: ${msg}`;
	}
	if (status === 401) {
		return "Antigravity authentication failed. Next: run /login antigravity, then retry.";
	}
	if (status === 403) {
		if (isIneligibleAccountFailure(status, text)) {
			return "Account is not eligible for Gemini Code Assist and was quarantined. Next: switch or add another eligible account.";
		}
		if (isTransientLicenseError(status, text)) {
			return "Antigravity returned a temporary license check error. Next: retry the request.";
		}
		if (/permission|forbidden|access/i.test(msg)) {
			return "Antigravity access was denied for this account or project. Next: try another model, re-login, or use an account with access.";
		}
		return `Antigravity denied this request. Next: re-login or try another model. Backend said: ${msg}`;
	}
	if (status === 404) {
		if (/Requested entity was not found/i.test(msg)) {
			return "This model is not available right now. Next: switch to gemini-helium, gemini-4-hydrogen, or another working model.";
		}
		return `Antigravity could not find the requested resource. Next: retry or switch models. Backend said: ${msg}`;
	}
	if (status === 408) return "Antigravity timed out. Next: retry the same request.";
	if (status === 409) {
		return "Antigravity reported a conflict for this request. Next: retry once or start a new chat session.";
	}
	if (status === 429) {
		const wait = msg.match(/Resets? in ([^.\n]+)/i)?.[1]?.trim();
		if (/Individual quota reached/i.test(msg)) {
			return `Quota reached. Please wait ${wait || "for reset"}. Next: switch models or try again after reset.`;
		}
		// Use the shared hard-quota-wall classifier for the common cases, plus the
		// extra "limit reached|reached your" patterns that only affect message
		// formatting (not the retry-loop break which uses isHardQuotaWall directly).
		const hardLimit =
			isHardQuotaWall(msg) ||
			(!/per\s*(?:minute|second|min|sec)|rpm|tpm|qps/i.test(msg) &&
				!/rate.?limit/i.test(msg) &&
				/limit reached|reached your/i.test(msg));
		if (hardLimit) {
			return `Quota reached.${wait ? ` Please wait ${wait}.` : ""} Next: switch models or retry later.`;
		}
		return "Rate limited by Antigravity (429 ResourceExhausted). Next: retrying automatically; if it persists, switch models.";
	}
	if (status === 500) {
		return "Antigravity had an internal server error. Next: retry in a moment or switch models.";
	}
	if (status === 502) return "Antigravity returned a bad gateway error. Next: retry in a moment.";
	if (status === 503) {
		if (/No capacity available/i.test(msg)) {
			return "This model has no capacity right now. Next: retry later or switch to another model.";
		}
		return "Antigravity is temporarily unavailable. Next: retry in a moment or switch models.";
	}
	if (status === 504) return "Antigravity timed out upstream. Next: retry in a moment.";
	return msg;
}

function createOutput(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: ANTIGRAVITY_API,
		provider: PROVIDER_ID,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function asToolCallArguments(args: Record<string, unknown> | undefined): ToolCall["arguments"] {
	return (args ?? {}) as ToolCall["arguments"];
}

/** Default response-header deadline for streaming requests (see fetchWithHeaderDeadline). */
const STREAM_HEADER_TIMEOUT_DEFAULT_MS = 180_000;
/** Default mid-body stall deadline: abort when no SSE bytes arrive for this long. */
const STREAM_STALL_TIMEOUT_DEFAULT_MS = 120_000;

class RecoverableStreamError extends Error { }
const TRANSIENT_SOCKET_CODES = new Set([
	"ECONNRESET",
	"ETIMEDOUT",
	"EPIPE",
	"ECONNABORTED",
	"ECONNREFUSED",
	"UND_ERR_SOCKET",
	"ERR_SOCKET_CLOSED",
]);
const TRANSIENT_SOCKET_MESSAGE =
	/ECONNRESET|socket hang up|connection closed before the body ended|Socket closed before response headers|TLS connection was established|network socket disconnected/i;
const MAX_SAME_ACCOUNT_SOCKET_PASSES = 2;

export function isTransientSocketError(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return false;
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current !== null && current !== undefined && !seen.has(current)) {
		seen.add(current);
		if (current instanceof Error) {
			if (current.name === "AbortError") return false;
			const code = (current as NodeJS.ErrnoException).code;
			if (typeof code === "string" && TRANSIENT_SOCKET_CODES.has(code)) return true;
			if (TRANSIENT_SOCKET_MESSAGE.test(current.message)) return true;
			current = current.cause;
			continue;
		}
		if (typeof current === "object") {
			const record = current as { code?: unknown; message?: unknown; cause?: unknown };
			if (typeof record.code === "string" && TRANSIENT_SOCKET_CODES.has(record.code)) return true;
			if (typeof record.message === "string" && TRANSIENT_SOCKET_MESSAGE.test(record.message)) {
				return true;
			}
			current = record.cause;
			continue;
		}
		if (typeof current === "string" && TRANSIENT_SOCKET_MESSAGE.test(current)) return true;
		break;
	}
	return false;
}


function envTimeoutMs(name: string, fallback: number): number {
	const raw = antigravityEnv(name);
	if (!raw || !/^\d+$/.test(raw)) return fallback;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value <= 2_147_483_647 ? value : fallback;
}

/** Includes hidden reasoning latency, but never resets on SSE heartbeats. */
export function streamFirstContentTimeoutMs(): number {
	return envTimeoutMs("STREAM_FIRST_CONTENT_TIMEOUT_MS", 120_000);
}

export function streamMaxAccountChanges(): number {
	return resolveStreamMaxAccountChanges();
}

/** Maximum consecutive transient-429 rotations before aborting, from ANTIGRAVITY_STREAM_MAX_TRANSIENT_ROTATIONS. */
export function streamMaxTransientRotations(): number {
	return envTimeoutMs("STREAM_MAX_TRANSIENT_ROTATIONS", 6);
}

/** Transient-429 rotation backoff base in ms, from ANTIGRAVITY_STREAM_TRANSIENT_BACKOFF_BASE_MS. */
function transientBackoffBaseMs(): number {
	return envTimeoutMs("STREAM_TRANSIENT_BACKOFF_BASE_MS", 2000);
}

/** Transient-429 rotation backoff cap in ms, from ANTIGRAVITY_STREAM_TRANSIENT_BACKOFF_CAP_MS. */
function transientBackoffCapMs(): number {
	return envTimeoutMs("STREAM_TRANSIENT_BACKOFF_CAP_MS", 30_000);
}

/**
 * Abortable sleep that resolves after `ms` or rejects immediately on signal abort.
 * Override `_rotationSleep` for deterministic tests.
 */
export let _rotationSleep: (ms: number, signal?: AbortSignal) => Promise<void> = (ms, signal) =>
	new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("Request was aborted"));
		const onAbort = () => { clearTimeout(timer); reject(new Error("Request was aborted")); };
		const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
/** Test hook: replace the rotation sleep implementation. */
export function _setRotationSleep(fn: typeof _rotationSleep): void {
	_rotationSleep = fn;
}

/**
 * Streaming header deadline in milliseconds, from ANTIGRAVITY_STREAM_HEADER_TIMEOUT_MS
 * (or the legacy NOAGY_ prefix). 0 disables the deadline; invalid values fall back
 * to the default.
 */
export function streamHeaderTimeoutMs(): number {
	return envTimeoutMs("STREAM_HEADER_TIMEOUT_MS", STREAM_HEADER_TIMEOUT_DEFAULT_MS);
}

/**
 * Mid-body stall deadline in milliseconds, from ANTIGRAVITY_STREAM_STALL_TIMEOUT_MS
 * (legacy NOAGY_ prefix honored). 0 disables. A healthy SSE stream emits bytes
 * continuously while generating, so a silent gap this long means the connection
 * is dead even though headers arrived — abort with a named error rather than
 * hanging until an external process timeout.
 */
export function streamStallTimeoutMs(): number {
	return envTimeoutMs("STREAM_STALL_TIMEOUT_MS", STREAM_STALL_TIMEOUT_DEFAULT_MS);
}

function stallError(stallMs: number): Error {
	return new RecoverableStreamError(`stream stalled: no data for ${stallMs}ms`);
}

/**
 * Guard a response body against mid-stream stalls while retaining caller
 * cancellation until the body finishes or is cancelled. The wrapper reads only
 * when its consumer pulls, preserving backpressure; its timer is unref'd so an
 * armed deadline cannot keep the process alive.
 */
function guardResponseBody(
	response: Response,
	controller: AbortController,
	stallMs: number,
	cleanup: () => void,
): Response {
	if (!response.body) {
		cleanup();
		return response;
	}
	const reader = response.body.getReader();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let finished = false;
	const finish = () => {
		if (finished) return;
		finished = true;
		if (timer) clearTimeout(timer);
		controller.signal.removeEventListener("abort", abortBody);
		cleanup();
		reader.releaseLock();
	};
	const reset = () => {
		if (stallMs <= 0) return;
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => controller.abort(stallError(stallMs)), stallMs);
		timer.unref?.();
	};
	let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
	const abortBody = () => {
		streamController?.error(controller.signal.reason);
		void reader.cancel(controller.signal.reason).catch(() => undefined);
		finish();
	};
	controller.signal.addEventListener("abort", abortBody, { once: true });
	reset();
	const guarded = new ReadableStream<Uint8Array>({
		start(controller) {
			streamController = controller;
		},
		async pull(streamController) {
			try {
				const chunk = await reader.read();
				if (finished) return;
				if (chunk.done) {
					finish();
					streamController.close();
					return;
				}
				if (!(chunk.value instanceof Uint8Array)) {
					throw new Error("Response body yielded an invalid chunk");
				}
				reset();
				streamController.enqueue(chunk.value);
			} catch (error) {
				if (finished) return;
				finish();
				streamController.error(error);
			}
		},
		async cancel(reason) {
			const cancelled = reader.cancel(reason);
			finish();
			controller.abort(reason);
			await cancelled;
		},
	});
	return new Response(guarded, response);
}

/**
 * Fetch with a response-header deadline and a mid-body stall watchdog. A server
 * can accept a request on a warm keep-alive socket and then never send response
 * headers (header phase), or send headers and then go silent mid-body (stall
 * phase); either way the request is aborted with a named error instead of
 * hanging until an external process timeout. Long healthy responses are never
 * cut: the header timer disarms once headers arrive, and the stall timer resets
 * on every chunk, so only genuine silence aborts.
 *
 * Exported with an injectable fetch for unit tests.
 */
export async function fetchWithHeaderDeadline(
	url: string,
	init: RequestInit,
	callerSignal: AbortSignal | undefined,
	timeoutMs: number,
	stallMs: number = 0,
	fetchFn: (input: string, init: RequestInit) => Promise<Response> = antigravityFetch,
): Promise<Response> {
	if (timeoutMs <= 0 && stallMs <= 0) {
		return fetchFn(url, { ...init, signal: callerSignal ?? init.signal });
	}
	const controller = new AbortController();
	const forward = () => controller.abort(callerSignal?.reason);
	const cleanup = () => callerSignal?.removeEventListener("abort", forward);
	callerSignal?.addEventListener("abort", forward, { once: true });
	if (callerSignal?.aborted) forward();
	const timer =
		timeoutMs > 0
			? setTimeout(
				() =>
					controller.abort(
						new RecoverableStreamError(`no response headers within ${timeoutMs}ms`),
					),
				timeoutMs,
			)
			: undefined;
	let responseBodyGuarded = false;
	let rejectAbort: (reason: unknown) => void = () => { };
	const aborted = new Promise<never>((_resolve, reject) => {
		rejectAbort = reject;
	});
	const onAbort = () => rejectAbort(controller.signal.reason);
	controller.signal.addEventListener("abort", onAbort, { once: true });
	if (controller.signal.aborted) onAbort();
	try {
		const pending = (
			controller.signal.aborted ? aborted : fetchFn(url, { ...init, signal: controller.signal })
		).then((response) => {
			if (controller.signal.aborted) {
				void response.body?.cancel(controller.signal.reason).catch(() => undefined);
				throw controller.signal.reason;
			}
			return response;
		});
		const response = await Promise.race([pending, aborted]);
		responseBodyGuarded = Boolean(response.body);
		return guardResponseBody(response, controller, stallMs, cleanup);
	} finally {
		if (timer) clearTimeout(timer);
		controller.signal.removeEventListener("abort", onAbort);
		if (!responseBodyGuarded) cleanup();
	}
}

/** Exported for unit tests. */
export async function streamResponse(
	response: Response,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	model?: Model<Api>,
	firstContentMsOrCost: number | PricingResolver = streamFirstContentTimeoutMs(),
	resolveCost: PricingResolver = costForModelId,
	onStarted?: () => void,
): Promise<boolean> {
	if (!response.body)
		throw new RecoverableStreamError("Antigravity API returned an empty response");
	const firstContentMs =
		typeof firstContentMsOrCost === "number" ? firstContentMsOrCost : streamFirstContentTimeoutMs();
	const pricingResolver = typeof firstContentMsOrCost === "function" ? firstContentMsOrCost : resolveCost;
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	// Consumed-prefix offset: the buffer is compacted once per network chunk instead of
	// re-copying the whole remainder for every SSE line.
	let scanStart = 0;
	let started = false;
	let currentBlock: ActiveBlock | null = null;
	let hasContent = false;
	const blocks = output.content;
	const blockIndex = () => blocks.length - 1;
	let rejectFirstContent: (reason: Error) => void = () => { };
	const firstContentDeadline = new Promise<never>((_resolve, reject) => {
		rejectFirstContent = reject;
	});
	const firstContentTimer =
		firstContentMs > 0
			? setTimeout(() => {
				const error = new RecoverableStreamError(
					`no meaningful model content within ${firstContentMs}ms`,
				);
				rejectFirstContent(error);
				void reader.cancel(error).catch(() => undefined);
			}, firstContentMs)
			: undefined;
	const meaningfulContent = () => {
		meaningful = true;
		if (firstContentTimer) clearTimeout(firstContentTimer);
	};
	let meaningful = false;

	const ensureStarted = () => {
		if (!started) {
			started = true;
			onStarted?.();
			stream.push({ type: "start", partial: output });
		}
	};

	const finishCurrent = () => {
		if (!currentBlock) return;
		if (currentBlock.type === "text") {
			stream.push({
				type: "text_end",
				contentIndex: blockIndex(),
				content: currentBlock.text,
				partial: output,
			});
		} else {
			stream.push({
				type: "thinking_end",
				contentIndex: blockIndex(),
				content: currentBlock.thinking,
				partial: output,
			});
		}
		currentBlock = null;
	};

	try {
		while (true) {
			const result = await (meaningful
				? reader.read()
				: Promise.race([reader.read(), firstContentDeadline]));
			if (result.done) break;
			if (!(result.value instanceof Uint8Array)) continue;
			buffer += decoder.decode(result.value, { stream: true });

			let newlineIdx: number;
			while ((newlineIdx = buffer.indexOf("\n", scanStart)) !== -1) {
				const line = buffer.slice(scanStart, newlineIdx);
				scanStart = newlineIdx + 1;
				if (!line.startsWith("data:")) continue;
				const json = line.slice(5).trim();
				if (!json || json === "[DONE]") continue;

				let chunk: StreamChunk;
				try {
					chunk = JSON.parse(json) as StreamChunk;
				} catch {
					continue;
				}

				if (chunk.error) {
					throw new Error(chunk.error.message || JSON.stringify(chunk.error));
				}

				const responseData = chunk.response || chunk;
				const candidate = responseData.candidates?.[0];

				for (const part of candidate?.content?.parts || []) {
					if (part.text !== undefined && part.text.length > 0) {
						meaningfulContent();
						hasContent = true;
						const isThinking = part.thought === true;
						const type = isThinking ? "thinking" : "text";
						if (!currentBlock || currentBlock.type !== type) {
							finishCurrent();
							currentBlock = isThinking
								? {
									type: "thinking",
									thinking: "",
									thinkingSignature: undefined,
								}
								: { type: "text", text: "" };
							blocks.push(currentBlock);
							ensureStarted();
							stream.push({
								type: isThinking ? "thinking_start" : "text_start",
								contentIndex: blockIndex(),
								partial: output,
							});
						}
						if (isThinking && currentBlock.type === "thinking") {
							currentBlock.thinking += part.text;
							if (part.thoughtSignature) currentBlock.thinkingSignature = part.thoughtSignature;
							stream.push({
								type: "thinking_delta",
								contentIndex: blockIndex(),
								delta: part.text,
								partial: output,
							});
						} else if (!isThinking && currentBlock.type === "text") {
							currentBlock.text += part.text;
							if (part.thoughtSignature) currentBlock.textSignature = part.thoughtSignature;
							stream.push({
								type: "text_delta",
								contentIndex: blockIndex(),
								delta: part.text,
								partial: output,
							});
						}
					}

					if (part.functionCall) {
						meaningfulContent();
						hasContent = true;
						finishCurrent();
						const rawId = part.functionCall.id || "";
						const toolCall: ToolCall = {
							type: "toolCall",
							id: sanitizeToolCallId(rawId, part.functionCall.name),
							name: part.functionCall.name || "",
							arguments: asToolCallArguments(part.functionCall.args),
							...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
						};
						blocks.push(toolCall);
						ensureStarted();
						stream.push({
							type: "toolcall_start",
							contentIndex: blockIndex(),
							partial: output,
						});
						stream.push({
							type: "toolcall_delta",
							contentIndex: blockIndex(),
							delta: JSON.stringify(toolCall.arguments),
							partial: output,
						});
						stream.push({
							type: "toolcall_end",
							contentIndex: blockIndex(),
							toolCall,
							partial: output,
						});
					}
				}

				if (candidate?.finishReason) {
					output.rawStopReason = candidate.finishReason;
					output.stopReason = blocks.some((b) => b.type === "toolCall")
						? StopReason.ToolUse
						: mapStopReason(candidate.finishReason);
				}

				if (responseData.usageMetadata) {
					const prompt = responseData.usageMetadata.promptTokenCount || 0;
					const cacheRead = responseData.usageMetadata.cachedContentTokenCount || 0;
					const thoughts = responseData.usageMetadata.thoughtsTokenCount || 0;
					output.usage.input = prompt - cacheRead;
					output.usage.output = (responseData.usageMetadata.candidatesTokenCount || 0) + thoughts;
					output.usage.reasoning = thoughts;
					output.usage.cacheRead = cacheRead;
					output.usage.totalTokens = responseData.usageMetadata.totalTokenCount || 0;
					const pricedModel = model ? repriceModel(model, pricingResolver) : undefined;
					if (pricedModel?.cost) {
						calculateCost(pricedModel, output.usage);
					} else {
						output.usage.cost = {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							total: 0,
						};
					}
				}
			}

			if (scanStart > 0) {
				buffer = buffer.slice(scanStart);
				scanStart = 0;
			}
		}

		finishCurrent();
		return hasContent;
	} finally {
		if (firstContentTimer) clearTimeout(firstContentTimer);
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

async function discoverAssistIfFallback(
	creds: AntigravityApiKey,
): Promise<LoadCodeAssistDetails | null> {
	if (antigravityEnv("PROJECT_ID")?.trim()) return null;
	if (creds.projectId && !creds.projectIdIsFallback && !isSyntheticProjectId(creds.projectId)) {
		return null;
	}
	return loadCodeAssistDetails(creds.token);
}

export function streamAntigravity(
	model: Model<Api>,
	context: Context | TranscriptContext,
	options?: AntigravityStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const opts = options ?? {};

	void runWithDiagnostics(async () => {
		const startTime = Date.now();
		const output = createOutput(model);
		let credentialSource: CredentialSource | undefined;
		try {
			if (opts.signal?.aborted) throw new Error("Request was aborted");
			const effort = opts.reasoning ?? "off";
			const isKnownModel = model.id in getCurrentAntigravityRouting();
			const baseRuntimeModel =
				antigravityEnv("RUNTIME_MODEL")?.trim() || getAntigravityRequestModelId(model.id, effort);
			credentialSource =
				opts.credentialSource?.forRequest?.(baseRuntimeModel) ?? opts.credentialSource;
			if (!opts.apiKey) await waitForPendingBootstrap();
			let creds: AntigravityApiKey;
			if (credentialSource?.prepare) {
				// Host-provided active auth must not bypass the model-aware account pool.
				creds = await credentialSource.current();
			} else if (opts.apiKey) {
				creds = parseApiKey(opts.apiKey);
			} else if (credentialSource) {
				creds = await credentialSource.current();
			} else {
				creds = parseApiKey(undefined);
			}
			const triedAccessTokens = new Set<string>([creds.token]);
			// Skip loadCodeAssist roundtrip when credentials already carry a non-synthetic projectId.
			const warmedAssist = await discoverAssistIfFallback(creds);
			let projectId = resolveProjectId({
				token: creds.token,
				warmedProject: warmedAssist?.projectId ?? null,
				credentialProjectId: creds.projectId,
			});
			let enabledCreditTypes =
				opts.enabledCreditTypes ??
				creds.enabledCreditTypes ??
				warmedAssist?.enabledCreditTypes ??
				getCachedEnabledCreditTypes(creds.token);
			setLastProjectId(projectId);

			let triedDynamicDiscovery = false;
			let initialRuntimeModel = baseRuntimeModel;
			// Skip pre-flight model discovery for known static models to optimize TTFT latency.
			// Dynamic lookup is only needed for unmapped custom models.
			if (!isKnownModel && !antigravityEnv("RUNTIME_MODEL")) {
				triedDynamicDiscovery = true;
				const dynamic = await fetchAvailableRuntimeModel(creds.token, projectId, baseRuntimeModel);
				if (dynamic?.id && /^(gemini-|claude-|gpt-oss-)/i.test(dynamic.id)) {
					initialRuntimeModel = dynamic.id;
				}
			}

			const runtimeCandidates = [initialRuntimeModel];
			const fallback = getFallbackRuntimeModel(initialRuntimeModel, effort);
			if (fallback && fallback !== initialRuntimeModel) {
				runtimeCandidates.push(fallback);
			}

			let requestHeaders = antigravityHeaders(creds.token);

			let response: Response | undefined;
			let lastText = "";
			let received = false;
			let runtimeModel = initialRuntimeModel;
			let accountChanges = 0;
			const maxAccountChanges = streamMaxAccountChanges();
			const maxTransientRotations = streamMaxTransientRotations();
			let consecutiveTransient429 = 0;

			let sameAccountSocketRetries = 0;
			while (true) {
				if (opts.signal?.aborted) throw new Error("Request was aborted");
				response = undefined;
				let sameAccountLicenseRetries = 0;
				let started = false;
				let bodyReadReset = false;
				try {
					for (let candIdx = 0; candIdx < runtimeCandidates.length; candIdx++) {
						runtimeModel = runtimeCandidates[candIdx]!;
						if (credentialSource?.prepare) {
							const previousIdentity = credentialSource.identity?.();
							const prepared = await credentialSource.prepare(runtimeModel, projectId);
							if (prepared.token !== creds.token) {
								if (previousIdentity !== credentialSource.identity?.()) {
									if (accountChanges >= maxAccountChanges)
										throw new Error(
											"Antigravity recovery exhausted: account-change budget reached.",
										);
									accountChanges++;
								}
								triedAccessTokens.add(prepared.token);
								creds = prepared;
								requestHeaders = antigravityHeaders(creds.token);
								projectId = resolveProjectId({
									token: creds.token,
									credentialProjectId: creds.projectId,
								});
								enabledCreditTypes =
									opts.enabledCreditTypes ??
									creds.enabledCreditTypes ??
									getCachedEnabledCreditTypes(creds.token);
								setLastProjectId(projectId);
							}
						}
						setLastResolvedRuntimeModel(runtimeModel, model.id);
						const body = JSON.stringify(
							buildRequest(
								model,
								context,
								projectId,
								{ ...opts, enabledCreditTypes },
								runtimeModel,
							),
						);

						const endpoints = endpointCandidates();
						for (let epIdx = 0; epIdx < endpoints.length; epIdx++) {
							const endpoint = endpoints[epIdx];
							setLastEndpoint(endpoint);
							try {
								response = await fetchWithHeaderDeadline(
									`${endpoint}/v1internal:streamGenerateContent?alt=sse`,
									{
										method: "POST",
										headers: requestHeaders,
										body,
									},
									opts.signal,
									streamHeaderTimeoutMs(),
									streamStallTimeoutMs(),
								);
							} catch (err) {
								if (opts.signal?.aborted) throw err;
								if (
									isTransientSocketError(err, opts.signal) ||
									err instanceof AgyResponseHeaderTimeoutError
								) {
									setLastError(safeError(err));
									response = undefined;
									if (epIdx + 1 < endpoints.length) continue;
									throw err;
								}
								throw err;
							}
							setLastStatus(response.status);
							if (response.ok) break;
							bodyReadReset = false;
							try {
								lastText = await response.text();
							} catch (bodyErr) {
								if (opts.signal?.aborted) throw bodyErr;
								bodyReadReset = true;
								lastText = safeError(bodyErr);
								setLastError(lastText);
							}
							if (
								response.status === 429 ||
								(!bodyReadReset &&
									response.status === 403 &&
									isIneligibleAccountFailure(response.status, lastText))
							) {
								break;
							}
							if (![403, 404, 429, 500, 502, 503, 504].includes(response.status)) break;
						}

						if (response?.ok) break;
						if (
							response?.status === 403 &&
							isTransientLicenseError(response.status, lastText) &&
							sameAccountLicenseRetries < 2
						) {
							const backoffMs = sameAccountLicenseRetries === 0 ? 1_000 : 2_000;
							sameAccountLicenseRetries++;
							await _rotationSleep(backoffMs, opts.signal);
							candIdx--;
							continue;
						}
						if (response?.status === 404) {
							if (candIdx + 1 < runtimeCandidates.length) {
								continue;
							}
							if (!triedDynamicDiscovery && candIdx === runtimeCandidates.length - 1) {
								triedDynamicDiscovery = true;
								const dynamic = await fetchAvailableRuntimeModel(
									creds.token,
									projectId,
									baseRuntimeModel,
								);
								if (
									dynamic?.id &&
									!runtimeCandidates.includes(dynamic.id) &&
									/^(gemini-|claude-|gpt-oss-)/i.test(dynamic.id)
								) {
									runtimeCandidates.push(dynamic.id);
									continue;
								}
							}
						}
						break;
					}

					if (!response || !response.ok) {
						if (antigravityEnv("DEBUG_DUMP") === "1") {
							try {
								const body = JSON.stringify(
									buildRequest(
										model,
										context,
										projectId,
										{ ...opts, enabledCreditTypes },
										runtimeModel,
									),
								);
								let parsedBody: unknown = body;
								try {
									parsedBody = JSON.parse(body) as unknown;
								} catch {
									parsedBody = body;
								}
								await (
									await import("node:fs/promises")
								).writeFile(
									"/tmp/antigravity-last-request.json",
									JSON.stringify(
										{
											status: response?.status,
											runtimeModel,
											lastText: lastText.slice(0, 4000),
											body: parsedBody,
										},
										null,
										2,
									),
								);
							} catch {
								// ignore dump failures
							}
						}
						const effectiveRoutingMode =
							typeof credentialSource?.selectedAccountId === "function"
								? resolveAccountRoutingMode(credentialSource.selectedAccountId())
								: resolveAccountRoutingMode();
						const friendly = friendlyAntigravityError(response?.status, lastText);
						if (
							response?.status === 429 ||
							(!bodyReadReset &&
								response?.status === 403 &&
								isIneligibleAccountFailure(response.status, lastText)) ||
							((response?.status === 401 || response?.status === 403) &&
								typeof credentialSource?.failed === "function" &&
								effectiveRoutingMode === "sticky-failover")
						) {
							throw new RecoverableStreamError(friendly);
						}
						throw new Error(
							`Antigravity API error (${response?.status ?? "no response"}, ${formatRequestDiagnostics({ projectId, runtimeModel })}): ${friendly}`,
						);
					}

					output.content = [];
					output.usage = {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							total: 0,
						},
					};
					// Avoid narrowing: streamResponse updates this field while parsing.
					Object.assign(output, { stopReason: "stop" });

					received = await streamResponse(
						response,
						stream,
						output,
						model,
						undefined,
						opts.pricingResolver,
						() => {
							started = true;
						},
					);
					if (received) break;
					throw new RecoverableStreamError("Antigravity API returned an empty response");
				} catch (rawError) {
					if (
						!opts.signal?.aborted &&
						!started &&
						output.content.length === 0 &&
						(!response || response.ok) &&
						!(rawError instanceof RecoverableStreamError) &&
						isTransientSocketError(rawError, opts.signal) &&
						sameAccountSocketRetries < MAX_SAME_ACCOUNT_SOCKET_PASSES
					) {
						const baseMs = sameAccountSocketRetries === 0 ? 500 : 1_500;
						const jitterMs = Math.floor(baseMs * 0.25 * Math.random());
						sameAccountSocketRetries++;
						setLastError(safeError(rawError));
						await _rotationSleep(baseMs + jitterMs, opts.signal);
						continue;
					}
					const error =
						rawError instanceof AgyResponseHeaderTimeoutError ||
						rawError instanceof AgyResponseIdleTimeoutError
							? new RecoverableStreamError(rawError.message, { cause: rawError })
							: rawError;
					let retryAccount = true;
					if (
						!opts.signal?.aborted &&
						response &&
						!response.ok &&
						([401, 403, 404, 429].includes(response.status) || response.status >= 500)
					) {
						retryAccount =
							(await credentialSource?.failed?.({
								runtimeModel,
								projectId,
								status: response.status,
								body: lastText,
								headers: response.headers,
							})) ?? true;
					} else if (!opts.signal?.aborted && error instanceof RecoverableStreamError) {
						retryAccount =
							(await credentialSource?.failed?.({
								runtimeModel,
								projectId,
								timeout: true,
							})) ?? true;
					}
					if (
						!opts.signal?.aborted &&
						output.content.length === 0 &&
						!retryAccount &&
						error instanceof RecoverableStreamError
					) {
						const hopLimit = credentialSource?.stickyHopLimitReached?.();
						if (hopLimit) {
							throw new Error(
								`${safeError(error)} Recovery exhausted: per-request sticky-hop limit reached (${hopLimit.used}/${hopLimit.max} hops). Next: raise maxStickyHops / streamMaxAccountChanges in /antigravity Settings, retry later, or switch models.`,
								{ cause: rawError },
							);
						}
					}
					if (
						opts.signal?.aborted ||
						output.content.length > 0 ||
						!retryAccount ||
						!(error instanceof RecoverableStreamError)
					)
						throw error;
					// Classify transient vs hard 429 for backoff and circuit breaker.
					const isTransient429 = response?.status === 429 && !isHardQuotaWall(lastText);
					if (isTransient429) {
						consecutiveTransient429++;
					} else {
						consecutiveTransient429 = 0;
					}
					const exhausted = (reason: string) =>
						new Error(
							`${safeError(error)} Recovery exhausted: ${reason} (${accountChanges}/${maxAccountChanges} account changes, ${consecutiveTransient429} consecutive transient 429s). Next: retry later or switch models.`,
						);
					if (isTransient429 && consecutiveTransient429 >= maxTransientRotations) {
						throw exhausted("transient rate-limit circuit breaker tripped");
					}
					if (accountChanges >= maxAccountChanges) throw exhausted("account-change budget reached");
					// Backoff before rotating on transient 429 to let IP burst limiter clear.
					if (isTransient429) {
						const backoff = Math.min(
							transientBackoffBaseMs() * 2 ** (consecutiveTransient429 - 1),
							transientBackoffCapMs(),
						);
						const jitter = Math.floor(backoff * 0.25 * Math.random());
						await _rotationSleep(backoff + jitter, opts.signal);
					}
					const next = await credentialSource?.rotate(triedAccessTokens);
					if (opts.signal?.aborted) throw new Error("Request was aborted", { cause: rawError });
					if (!next || triedAccessTokens.has(next.token)) {
						throw exhausted("no eligible untried account");
					}
					accountChanges++;
					triedAccessTokens.add(next.token);
					creds = next;
					requestHeaders = antigravityHeaders(creds.token);
					const switchedAssist = await discoverAssistIfFallback(creds);
					projectId = resolveProjectId({
						token: creds.token,
						warmedProject: switchedAssist?.projectId ?? null,
						credentialProjectId: creds.projectId,
					});
					enabledCreditTypes =
						opts.enabledCreditTypes ??
						creds.enabledCreditTypes ??
						switchedAssist?.enabledCreditTypes ??
						getCachedEnabledCreditTypes(creds.token);
					setLastProjectId(projectId);
				}
			}

			if (!received) throw new Error("Antigravity API returned an empty response");
			if (opts.signal?.aborted) throw new Error("Request was aborted");
			if (output.stopReason !== "error" && output.stopReason !== "aborted")
				await credentialSource?.succeeded?.();
			await credentialSource?.release?.();
			setLastLatencyMs(Date.now() - startTime);
			if (output.stopReason === "error" || output.stopReason === "aborted") {
				const errorDetail =
					output.rawStopReason === "MALFORMED_FUNCTION_CALL"
						? "Gemini returned MALFORMED_FUNCTION_CALL (invalid tool-call JSON). Retry the turn; if it keeps happening, switch models."
						: output.rawStopReason
							? `Provider stopped with: ${output.rawStopReason}`
							: "An unknown error occurred";
				output.errorMessage = output.errorMessage || errorDetail;
				setLastError(output.errorMessage);
				stream.push({
					type: "error",
					reason: output.stopReason,
					error: output,
				});
			} else if (output.stopReason === "pending") {
				throw new Error("Antigravity API returned no stop reason");
			} else {
				stream.push({
					type: "done",
					reason: output.stopReason,
					message: output,
				});
			}
			stream.end();
		} catch (error) {
			setLastLatencyMs(Date.now() - startTime);
			output.stopReason = opts.signal?.aborted ? "aborted" : "error";
			output.errorMessage = safeError(error).replace(
				/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
				"[redacted-email]",
			);
			try {
				await credentialSource?.release?.();
			} catch (releaseError) {
				output.errorMessage += ` Health reservation cleanup failed: ${safeError(releaseError)}`;
			}
			setLastError(output.errorMessage);
			// Ensure endpoint is recorded even if failure happened before setLastEndpoint.
			if (!getCurrentEndpoint() && endpointCandidates()[0]) {
				setLastEndpoint(endpointCandidates()[0]);
			}
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	});

	return stream;
}
