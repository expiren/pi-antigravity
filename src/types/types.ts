import type { Server } from "node:http";
import type {
  OAuthCredentials,
  SimpleStreamOptions,
  TextContent,
  ThinkingContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { GeminiRole, GeminiToolCallingMode, ThinkingEffort, ToolChoice } from "./enums.js";
import type { PricingResolver } from "../models/pricing.js";

// OAuth & Auth Types
export type AntigravityOAuthCredentials = OAuthCredentials & {
  projectId?: string;
  email?: string;
  enabledCreditTypes?: string[];
};

export type AntigravityApiKey = {
  token: string;
  projectId: string;
  projectIdIsFallback?: boolean;
  enabledCreditTypes?: string[];
};

export type DynamicModelInfo = {
  id: string;
  experiments?: string[];
  apiProvider?: string;
  modelProvider?: string;
  model?: string;
};

export type CallbackServer = {
  server: Server;
  waitForCode: () => Promise<{ code: string; state: string }>;
  cleanup: () => void;
};

// Model Types
export type AntigravityRouting = {
  off?: string;
  routing?: Partial<Record<ThinkingEffort, string>>;
  defaultRequestId?: string;
};

// Stream & API Types
export const ANTIGRAVITY_API = "antigravity-api" as const;
export type AntigravityApi = typeof ANTIGRAVITY_API;

export interface CredentialSource {
  current(): Promise<AntigravityApiKey>;
  /** Select an eligible untried account for pre-output recovery; undefined when exhausted. */
  rotate(excluded: ReadonlySet<string>): Promise<AntigravityApiKey | undefined>;
  /** Optional V3 hooks; legacy single-key and test sources retain their V2 contract. */
  forRequest?(runtimeModel: string): CredentialSource;
  prepare?(runtimeModel: string, projectId: string): Promise<AntigravityApiKey>;
  identity?(): string | undefined;
  selectedAccountId?(): string | undefined;
  stickyHopLimitReached?(): { used: number; max: number } | undefined;
  failed?(observation: CredentialFailure): Promise<boolean>;
  succeeded?(): Promise<void>;
  release?(): Promise<void>;
}

export type CredentialFailure = {
  runtimeModel: string;
  projectId: string;
  status?: number;
  body?: string;
  headers?: Headers;
  timeout?: boolean;
};

export type AntigravityStreamOptions = Omit<SimpleStreamOptions, "toolChoice"> & {
  toolChoice?: ToolChoice;
  credentialSource?: CredentialSource;
  /** Display-only estimates, resolved again when usage arrives. */
  pricingResolver?: PricingResolver;
  enabledCreditTypes?: string[];
};

export type GeminiTextPart = { text: string; thoughtSignature?: string };
export type GeminiInlineDataPart = { inlineData: { mimeType: string; data: string } };
export type GeminiThoughtPart = {
  thought: true;
  text: string;
  thoughtSignature?: string;
};
export type GeminiFunctionCallPart = {
  functionCall: {
    name: string;
    args: Record<string, unknown>;
    id?: string;
  };
  thoughtSignature?: string;
};
export type GeminiFunctionResponsePart = {
  functionResponse: {
    name: string;
    response: { error: string } | { output: string };
    id?: string;
  };
};
export type GeminiPart =
  | GeminiTextPart
  | GeminiInlineDataPart
  | GeminiThoughtPart
  | GeminiFunctionCallPart
  | GeminiFunctionResponsePart;

export type GeminiContent = {
  role: GeminiRole;
  parts: GeminiPart[];
};

export type GeminiFunctionDeclaration = {
  name: string;
  description: string;
  parameters?: unknown;
  parametersJsonSchema?: unknown;
};

export type GeminiToolConfig = {
  functionCallingConfig: {
    mode: GeminiToolCallingMode;
  };
};

export type ThinkingWire =
  | {
      includeThoughts: boolean;
      thinkingBudget: number;
    }
  | {
      includeThoughts: boolean;
      thinkingLevel: "LOW" | "MEDIUM" | "HIGH" | 100;
    };

export type GeminiGenerationConfig = {
  temperature?: number;
  maxOutputTokens?: number;
  thinkingConfig?: ThinkingWire;
};

export type GeminiRequestBody = {
  contents: GeminiContent[];
  systemInstruction?: {
    role: "user";
    parts: GeminiTextPart[];
  };
  tools?: { functionDeclarations: GeminiFunctionDeclaration[] }[];
  labels?: Record<string, string>;
  generationConfig?: GeminiGenerationConfig;
  sessionId?: string;
  toolConfig?: GeminiToolConfig;
};

export type AntigravityGenerateRequest = {
  project: string;
  requestId: string;
  request: GeminiRequestBody;
  model: string;
  userAgent: "antigravity";
  requestType: "agent";
  enabledCreditTypes?: string[];
};

export type StreamPart = {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
};

export type StreamUsageMetadata = {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
};

export type StreamCandidate = {
  content?: { parts?: StreamPart[] };
  finishReason?: string;
};

export type StreamResponseData = {
  candidates?: StreamCandidate[];
  usageMetadata?: StreamUsageMetadata;
};

export type StreamChunk = StreamResponseData & {
  error?: { message?: string };
  response?: StreamResponseData;
};

export type LooseImageBlock = {
  type: "image";
  data?: string;
  mimeType?: string;
  mediaType?: string;
  source?: { data?: string; mediaType?: string };
};

export type ContentBlock = TextContent | ThinkingContent | ToolCall | LooseImageBlock;

export type ActiveTextBlock = TextContent;
export type ActiveThinkingBlock = ThinkingContent;
export type ActiveBlock = ActiveTextBlock | ActiveThinkingBlock;

// Usage & Quota Types
export type QuotaBucket = {
  bucketId: string;
  displayName: string;
  window?: string;
  resetTime?: string;
  description?: string;
  remainingFraction: number;
};

export type QuotaGroup = {
  displayName: string;
  description?: string;
  buckets: QuotaBucket[];
};

export type ModelQuotaRow = {
  modelId: string;
  displayName?: string;
  remainingFraction?: number;
  resetTime?: string;
  modelProvider?: string;
  supportsThinking?: boolean;
  supportsImages?: boolean;
  recommended?: boolean;
};

export type TierInfo = {
  id?: string;
  name?: string;
  description?: string;
};

export type AccountUsage = {
  projectId: string;
  endpoint: string;
  email?: string;
  productTier?: TierInfo;
  paidTier?: TierInfo;
  planLabel?: string;
  groups: QuotaGroup[];
  groupDescription?: string;
  /** Set when the (subscription-gated) quota-summary RPC was unavailable, e.g. free-tier SUBSCRIPTION_REQUIRED. */
  quotaSummaryError?: string;
  models: ModelQuotaRow[];
  defaultAgentModelId?: string;
  fetchedAt: number;
};

export type ApiErrorBody = {
  error?: { message?: string };
  raw?: string;
};

export type QuotaBucketRaw = {
  bucketId?: unknown;
  displayName?: unknown;
  window?: unknown;
  resetTime?: unknown;
  description?: unknown;
  remainingFraction?: unknown;
};

export type QuotaGroupRaw = {
  displayName?: unknown;
  description?: unknown;
  buckets?: QuotaBucketRaw[];
};

export type QuotaSummaryRaw = {
  description?: unknown;
  groups?: QuotaGroupRaw[];
};

export type ModelInfoRaw = {
  disabled?: unknown;
  isInternal?: unknown;
  displayName?: unknown;
  label?: unknown;
  modelName?: unknown;
  model?: unknown;
  modelProvider?: unknown;
  apiProvider?: unknown;
  supportsThinking?: unknown;
  supportsImages?: unknown;
  recommended?: unknown;
  maxOutputTokens?: unknown;
  quotaInfo?: {
    remainingFraction?: unknown;
    resetTime?: unknown;
  };
};

export type AvailableModelsRaw = {
  models?: Record<string, ModelInfoRaw>;
  defaultAgentModelId?: unknown;
  defaultAgentModel?: unknown;
  imageGenerationModelIds?: string[];
};

export type LoadCodeAssistCreditRaw = {
  creditType?: unknown;
  minimumCreditAmountForUsage?: unknown;
};

export type TierRaw = {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  availableCredits?: LoadCodeAssistCreditRaw[];
};

export type LoadCodeAssistRaw = {
  currentTier?: TierRaw;
  paidTier?: TierRaw;
};
