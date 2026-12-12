import { createHash } from "node:crypto";
import type { ModelInfo } from "../config.js";
import type { ToolDefinition } from "./tools.js";

export interface PromptCacheMessage {
  role: string;
  content?: string;
  /** Internal hint: the reusable part of a system message ends at this UTF-16 offset. */
  cachePrefixLength?: number;
}

// Clients are recreated between rounds. Weak keys keep dispatch history local
// to live transcript objects without retaining completed sessions or tool bodies.
const dispatchedContent = new WeakMap<PromptCacheMessage, string | undefined>();
export function markPromptDispatched(messages: PromptCacheMessage[]): void {
  for (const message of messages) dispatchedContent.set(message, message.content);
}
export function wasPromptDispatched(message: PromptCacheMessage): boolean {
  return dispatchedContent.has(message) && dispatchedContent.get(message) === message.content;
}

/** Give a streaming peer a short opportunity to finish prompt processing. */
export function waitForPromptPrefill(firstContent: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const release = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", release);
      resolve();
    };
    const timer = setTimeout(release, 2000);
    timer.unref?.();
    signal?.addEventListener("abort", release, { once: true });
    void firstContent.then(release, release);
  });
}

/** Keep the original prompt text intact while exposing its static boundary to the transport. */
export function cacheableSystemMessage(content: string, prefix: string): PromptCacheMessage & { role: "system"; content: string } {
  return { role: "system", content, ...(prefix && content.startsWith(prefix) ? { cachePrefixLength: prefix.length } : {}) };
}

export function isOfficialEndpoint(model: ModelInfo, hostname: string): boolean {
  try { return new URL(model.url).hostname === hostname; } catch { return false; }
}

/** Prefix routing is automatic from GPT-5.6 onward; never send vendor extensions to proxies. */
export function openAIPromptCacheKey(model: ModelInfo, messages: PromptCacheMessage[], tools?: ToolDefinition[]): string | undefined {
  if (!isOfficialEndpoint(model, "api.openai.com")) return undefined;
  const version = /^gpt-(\d+)(?:\.(\d+))?/i.exec(model.name);
  if (version && (+version[1] > 5 || +version[1] === 5 && +(version[2] ?? 0) >= 6)) return undefined;
  if (!version && !/^o\d/i.test(model.name)) return undefined;
  const system = messages.find(message => message.role === "system" && message.content);
  if (!system && !tools?.length) return undefined;
  // Do not hash the whole request: changing a user message, step directive, or
  // evidence tail must not send an otherwise reusable prefix to another route.
  const prefix = system?.content?.slice(0, Math.min(system.cachePrefixLength ?? 4096, 4096)) ?? "";
  const hash = createHash("sha256").update(JSON.stringify({ model: model.name, prefix, tools: tools ?? [] })).digest("hex");
  return `neutrino:${hash.slice(0, 55)}`;
}

export interface AnthropicInputUsage {
  input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Anthropic deltas replace cumulative counts only when they contain a number. */
export function updateAnthropicInputUsage(
  usage: AnthropicInputUsage,
  update: Partial<Record<keyof AnthropicInputUsage, unknown>>,
): boolean {
  let updated = false;
  for (const key of ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const) {
    const count = update[key];
    if (typeof count !== "number" || !Number.isFinite(count)) continue;
    usage[key] = count;
    updated = true;
  }
  return updated;
}

/** Anthropic reports uncached, read, and write tokens separately; all consume context/budget. */
export function anthropicInputTokens(usage: AnthropicInputUsage): number {
  return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
}
