import { join } from "node:path";

import type { ThinkingLevelMap } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";

export const CLIPROXY_PROVIDER = "cliproxyapi";

/** Default model: grok-4.5, with a 500,000-token context window. */
export const DEFAULT_MODEL_ID = "grok-4.5";
export const DEFAULT_CONTEXT_WINDOW = 500_000;
export const DEFAULT_MAX_TOKENS = 8192;

export type ModelInput = "text" | "image";
export const DEFAULT_MODEL_INPUT: readonly ModelInput[] = ["text"];

export type CoreConfig = {
  /** The session storage (Durable). */
  databasePath: string;
  /** The business database: records that keep growing. */
  recordsPath: string;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  /** Context window of the model; compaction thresholds derive from it. */
  contextWindow: number;
  /** Maximum tokens of one model response. */
  maxTokens: number;
  /** Input modalities accepted by the configured model; defaults to `["text"]`. */
  modelInput?: readonly ModelInput[];
};

function requireEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positiveIntEnv(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return value;
}

function modelInputEnv(env: Record<string, string | undefined>, name: string): readonly ModelInput[] {
  const raw = env[name]?.trim();
  if (!raw) return DEFAULT_MODEL_INPUT;
  const parts = raw
    .split(/[\s,]+/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const unique: ModelInput[] = [];
  for (const part of parts) {
    if (part !== "text" && part !== "image") throw new Error(`${name} must list only "text" and "image", got "${raw}"`);
    if (!unique.includes(part)) unique.push(part);
  }
  if (!unique.includes("text")) throw new Error(`${name} must include "text", got "${raw}"`);
  return unique;
}

/** Reads core config from the environment; throws naming the first missing or invalid variable. `dataDir` holds the SQLite files. */
export function loadCoreConfig(dataDir: string, env: Record<string, string | undefined> = process.env): CoreConfig {
  return {
    databasePath: join(dataDir, "agent.sqlite"),
    recordsPath: join(dataDir, "app.sqlite"),
    baseUrl: requireEnv(env, "LLM_BASE_URL"),
    apiKey: requireEnv(env, "LLM_API_KEY"),
    modelId: env.PI_DURABLE_MODEL || DEFAULT_MODEL_ID,
    contextWindow: positiveIntEnv(env, "PI_DURABLE_CONTEXT_WINDOW", DEFAULT_CONTEXT_WINDOW),
    maxTokens: positiveIntEnv(env, "PI_DURABLE_MAX_TOKENS", DEFAULT_MAX_TOKENS),
    modelInput: modelInputEnv(env, "PI_DURABLE_MODEL_INPUT"),
  };
}

/**
 * A model of the gateway besides the configured one; the window and the response limit default to the configured model's.
 * `thinkingLevelMap` renames the levels the gateway wants (`{ minimal: "low" }`) or marks them unsupported (`null`).
 * An entry with the configured model's id adds these overrides to the configured model.
 */
export type GatewayModel = {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  thinkingLevelMap?: ThinkingLevelMap;
  reasoning?: boolean;
  input?: readonly ModelInput[];
};

/** Models of the OpenAI-compatible gateway: the configured one plus `extra`, which conversations may move to. */
export function createCliproxyModels(
  config: Pick<CoreConfig, "baseUrl" | "apiKey" | "modelId" | "contextWindow" | "maxTokens" | "modelInput">,
  extra: readonly GatewayModel[] = [],
): Models {
  const models = createModels();
  const configured: GatewayModel = { ...extra.find((model) => model.id === config.modelId), id: config.modelId };
  const all: GatewayModel[] = [configured, ...extra.filter((model) => model.id !== config.modelId)];
  models.setProvider(
    createProvider({
      id: CLIPROXY_PROVIDER,
      name: "OpenAI-compatible",
      baseUrl: config.baseUrl,
      auth: { apiKey: { name: "LLM API key", resolve: async () => ({ auth: { apiKey: config.apiKey }, source: "LLM_API_KEY" }) } },
      models: all.map((model) => ({
        id: model.id,
        name: model.id,
        api: "openai-completions" as const,
        provider: CLIPROXY_PROVIDER,
        baseUrl: config.baseUrl,
        reasoning: model.reasoning ?? true,
        input: [...(model.input ?? config.modelInput ?? DEFAULT_MODEL_INPUT)],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: model.contextWindow ?? config.contextWindow,
        maxTokens: model.maxTokens ?? config.maxTokens,
        ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
      })),
      api: openAICompletionsApi(),
    }),
  );
  return models;
}
