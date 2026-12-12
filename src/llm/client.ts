import { INTENSITY_PARAMS, intensityForModel, modelUsesReasoning, type ModelInfo } from "../config.js";
import type { ToolDefinition } from "./tools.js";
import { DiagnosticRequest, diagnosticHash, type DiagnosticRequestContext } from "./diagnostics.js";
import { currentTask, TaskControlError, type AgentError } from "./runtime.js";
import { inputTokenBound, DEFAULT_OUTPUT_TOKENS } from "./context.js";
import { anthropicInputTokens, isOfficialEndpoint, markPromptDispatched, openAIPromptCacheKey, updateAnthropicInputUsage, type AnthropicInputUsage, type PromptCacheMessage } from "./prompt-cache.js";
import {
  HttpStatusError,
  describeError,
  isRetriableFailure,
  retryDelayMs,
  retryPolicy,
  waitBeforeRetry,
  type RetryNotice,
  type RetryPolicy,
} from "./retry.js";

// Callers import `describeError` from this module; it lives next to the
// classification helpers that share the same "is this a dropped connection?"
// knowledge, so it is re-exported rather than duplicated.
export { describeError } from "./retry.js";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface UsageInfo {
  prompt: number;
  completion: number;
  total: number;
}

/** OpenAI reasoning models require max_completion_tokens; other compatible APIs use max_tokens. */
export function completionLimit(model: ModelInfo, provider: string, tokens: number): Record<string, number> {
  let official = false;
  try { official = new URL(model.url).hostname === "api.openai.com"; } catch { /* Test/local endpoints may omit a URL. */ }
  return official || /^openai$/i.test(provider) || /^(?:o\d|gpt-[5-9])(?:\b|[.-])/i.test(model.name)
    ? { max_completion_tokens: tokens } : { max_tokens: tokens };
}

/** Current DeepSeek models expose API effort independently of sampling controls. */
export function deepSeekEffort(model: ModelInfo, provider: string, intensity: string): "low" | "high" | "max" | undefined {
  let official = false;
  try { official = new URL(model.url).hostname === "api.deepseek.com"; } catch { /* Local benchmark routes retain the provider name. */ }
  if ((!official && provider.toLowerCase() !== "deepseek") ||
      !/^deepseek-(?:flash|v4(?:[.-]|$))/i.test(model.name)) return undefined;
  const level = intensity.toLowerCase();
  return level === "max" || level === "ultra" ? "max" : level === "low" ? "low" : "high";
}

interface ApiMessage extends PromptCacheMessage {
  reasoning_content?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
  name?: string;
  /** Original Anthropic blocks, including signed thinking between tool calls. */
  anthropic_content?: unknown[];
}

export interface CompletionMessage {
  role: "user" | "assistant";
  content: string;
}

/** Give up if the server has not started to respond within this window. */
const CONNECT_TIMEOUT_MS = 120_000;
const DEFAULT_STREAM_IDLE_MS = 180_000;
const DEFAULT_STREAM_PROGRESS_MS = 600_000;
const lastProgress = new WeakMap<object, number>();
const streamProgress = new WeakMap<object, number>();

function markStreamProgress(reader: object): void {
  streamProgress.set(reader, Date.now());
  const runtime = currentTask()?.runtime;
  if (runtime && Date.now() - (lastProgress.get(runtime) ?? 0) >= 5000) {
    lastProgress.set(runtime, Date.now()); runtime.note("model_progress", { kind: "content" });
  }
}

/** Bound a silent response body, independently of legitimate long tools. */
async function readStreamPart(reader: ReadableStreamDefaultReader<Uint8Array>, options: StreamOptions) {
  const configured = options.streamIdleTimeoutMs ?? Number(process.env.NEUTRINO_STREAM_IDLE_TIMEOUT_MS);
  const idleMs = Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_STREAM_IDLE_MS;
  const configuredProgress = options.streamProgressTimeoutMs ?? Number(process.env.NEUTRINO_STREAM_PROGRESS_TIMEOUT_MS);
  const progressMs = Number.isSafeInteger(configuredProgress) && configuredProgress > 0 ? configuredProgress : DEFAULT_STREAM_PROGRESS_MS;
  if (!streamProgress.has(reader)) streamProgress.set(reader, Date.now());
  const remaining = Math.max(1, progressMs - (Date.now() - streamProgress.get(reader)!));
  let timer: NodeJS.Timeout | undefined;
  try {
    const part = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(remaining <= idleMs ? `Model response timed out: no content progress for ${progressMs}ms` : `Model response timed out: no stream data for ${idleMs}ms`));
          void reader.cancel().catch(() => {});
        }, Math.min(idleMs, remaining));
      }),
    ]);
    return part;
  } finally { clearTimeout(timer); }
}

async function responseText(response: Response, options: StreamOptions, maxChars = Infinity): Promise<string> {
  if (!response.body) throw new Error("empty response body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const part = await readStreamPart(reader, options);
      if (part.done) break;
      markStreamProgress(reader);
      text += decoder.decode(part.value, { stream: true });
      if (text.length >= maxChars) return text.slice(0, maxChars);
    }
    return text + decoder.decode();
  } finally { try { await reader.cancel(); } catch { /* Closed body. */ } }
}

async function responseJson(response: Response, options: StreamOptions): Promise<unknown> {
  return JSON.parse(await responseText(response, options));
}

export interface StreamOptions {
  /** Override response-body inactivity timeout; never an overall task deadline. */
  streamIdleTimeoutMs?: number;
  /** Bound heartbeat-only streams without timing out active reasoning/text/tools. */
  streamProgressTimeoutMs?: number;
  /** Internal opt-in timing metadata; never included in a provider payload. */
  diagnostic?: DiagnosticRequestContext;
  diagnosticObserver?: DiagnosticRequest;
  /** Called once when Chat Completions yields its first reasoning, text or tool call. */
  onFirstContent?: () => void;
  maxOutputTokens?: number;
  /** Request JSON on known compatible endpoints; other providers retain prompt-based JSON. */
  jsonOutput?: boolean;
  /** Lightweight auxiliary completions: disable thinking, or use the supplied effort when needed. */
  minimizeReasoning?: boolean;
  /** Reserved final request after normal request capacity has been spent. */
  final?: boolean;
  /** Cancels both the connection and an in-progress response body. */
  signal?: AbortSignal;
  /**
   * Reported before each wait so the UI can explain why the stream went quiet
   * for up to 160s instead of looking hung.
   */
  onRetry?: (notice: RetryNotice) => void;
  /**
   * Polled during the waits: a paused turn, a newer message or a quit has no
   * interest in the reply any more, and must not be held up by a long backoff.
   */
  cancelled?: () => boolean;
  /** Override the policy (tests, or a caller with its own budget). */
  retry?: Partial<RetryPolicy>;
}

/** Provider controls for lightweight UI text, kept separate from the active chat's settings. */
function minimalReasoningParams(model: ModelInfo, provider: string, intensity: string): Record<string, unknown> {
  const name = model.name.toLowerCase();
  if (provider.toLowerCase() === "deepseek" || /^deepseek-/.test(name)) {
    return { thinking: { type: "disabled" } };
  }
  if (provider === "Anthropic") {
    // Some recent Claude models always think; low adaptive effort is their minimum.
    if (/^claude-(?:fable|mythos)-|^claude-opus-5[.-]5/.test(name)) {
      return { thinking: { type: "adaptive" }, output_config: { effort: intensity.toLowerCase() } };
    }
    if (/^claude-sonnet-5[.-]5/.test(name)) {
      return { thinking: { type: "between_tools" }, output_config: { effort: "low" } };
    }
    if (/^claude-(?:opus|sonnet|haiku)-[4-9]|^claude-3[.-]7/.test(name)) {
      return { thinking: { type: "disabled" } };
    }
    // Older models do not think unless explicitly enabled.
    return { temperature: 0.1 };
  }
  if (/^(?:o\d|gpt-[5-9])(?:\b|[.-])/.test(name)) {
    let effort = intensity.toLowerCase();
    if (effort === "low" && /^gpt-5(?:[.-](?:mini|nano))?(?:-\d{4}.*)?$/.test(name)) effort = "minimal";
    else if (effort === "low" && /^gpt-5\.\d/.test(name) && !/codex|pro/.test(name)) effort = "none";
    else if (/^gpt-5-pro(?:-|$)/.test(name)) effort = "high";
    // o1-mini/preview predate the effort parameter.
    return /^o1-(?:mini|preview)/.test(name) ? {} : { reasoning_effort: effort };
  }
  if (modelUsesReasoning(provider, model)) return { reasoning_effort: intensity.toLowerCase() };
  return { temperature: 0.1, top_p: 0.1 };
}

/**
 * System prompt used when compressing a long conversation. The instruction
 * spells out exactly what must survive compression (goals, decisions, files,
 * commands) so the summary stays useful for continuing the work.
 */
const SUMMARY_SYSTEM_PROMPT =
  "You compress the conversation history of an AI coding assistant so it fits in a smaller context window. " +
  "Write a dense, factual summary in the same language as the conversation. Preserve: the user's goals and " +
  "constraints, decisions that were made, files created or modified (with their paths), commands that were run " +
  "and their meaningful results, and any unresolved problems or next steps. Drop pleasantries, restated " +
  "instructions and redundant tool output. Output only the summary, with no preface.";

/**
 * One POST, bounded by a connect timeout.
 *
 * Retrying deliberately does *not* happen here: only the caller knows whether a
 * token already reached the user, and nesting two retry loops would multiply
 * both the request count and the total wait by the attempt budget.
 */
async function postStream(url: string, init: RequestInit, diagnostic?: DiagnosticRequest): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort(init.signal?.reason);
  if (init.signal?.aborted) abort();
  else init.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error(`request timed out after ${CONNECT_TIMEOUT_MS / 1000}s`)),
    CONNECT_TIMEOUT_MS,
  );
  try {
    if (diagnostic && typeof init.body === "string") diagnostic.dispatch(init.body);
    const response = await fetch(url, { ...init, signal: controller.signal });
    diagnostic?.headers(response.status);
    return response;
  } finally {
    clearTimeout(timer);
    // The caller's stream controller is aborted in streamTurn's finally, so
    // this listener also covers cancellation after the response headers.
    if (controller.signal.aborted) init.signal?.removeEventListener("abort", abort);
  }
}

/** The policy a stream will actually use, with any per-call override applied. */
function resolvePolicy(options: StreamOptions): RetryPolicy {
  return { ...retryPolicy(), ...options.retry };
}

/**
 * Wait before the next attempt, telling the caller why the stream went quiet.
 * Returns false when the caller stopped caring during the wait.
 */
async function pauseForRetry(
  attempt: number,
  policy: RetryPolicy,
  error: unknown,
  options: StreamOptions,
): Promise<boolean> {
  const delayMs = retryDelayMs(attempt - 1, policy);
  options.diagnosticObserver?.retry(delayMs);
  options.onRetry?.({ attempt: attempt + 1, attempts: policy.attempts, delayMs, reason: describeError(error) });
  return waitBeforeRetry(attempt - 1, policy, options.cancelled);
}

export class LLMClient {
  readonly professional: boolean;
  model: ModelInfo;
  provider: string;
  intensity: string;
  temperature: number;
  top_p: number;
  toolCalls: ToolCall[] = [];
  usage: UsageInfo | null = null;
  outcome: { status: "completed" | "failed" | "cancelled"; error?: AgentError } | null = null;
  finishReason: string | null = null;
  /**
   * The thinking text streamed alongside the reply. DeepSeek's thinking mode
   * requires it to be echoed back on the assistant message that carries a tool
   * call, so the agent loops attach it to that message.
   */
  reasoningContent = "";
  anthropicContent: unknown[] = [];
  private anthropicUsageComplete = false;

  constructor(model: ModelInfo, provider: string, intensity: string, options: { professional?: boolean } = {}) {
    this.model = model;
    this.provider = provider;
    this.professional = options.professional === true;
    // Final safety net: even a stale UI, a saved session or a hand-edited
    // selection can never send a level this model does not declare.
    this.intensity = this.professional ? intensity.trim().toLowerCase() || "high" : intensityForModel(model, intensity);
    const sampling = this.professional
      ? this.intensity.charAt(0).toUpperCase() + this.intensity.slice(1)
      : this.intensity;
    const params = INTENSITY_PARAMS[sampling] ?? INTENSITY_PARAMS["High"];
    this.temperature = params.temperature;
    this.top_p = params.top_p;
  }

  /**
   * Ask the model to compress a transcript into a short summary. Returns an
   * empty string on any failure so the caller can fall back to simply dropping
   * the old messages. Uses a throw-away request (no tools) via the normal
   * streaming path, so provider differences are handled for free.
   */
  async summarize(transcript: string, options: StreamOptions = {}): Promise<string> {
    const messages: ApiMessage[] = [
      { role: "system", content: SUMMARY_SYSTEM_PROMPT },
      { role: "user", content: transcript },
    ];
    let out = "";
    const streamOptions = currentTask()?.runtime.diagnostics ? { ...options, diagnostic: { ...options.diagnostic, role: "compression" as const } } : options;
    for await (const chunk of this.streamTurn(messages, undefined, streamOptions)) out += chunk;
    const text = out.trim();
    if (this.outcome?.status === "failed" || !text || text.startsWith("[Error")) return "";
    return text;
  }

  /**
   * Completion with its own system prompt and, when needed, its own follow-ups.
   * Reviewer transcripts are separate from the conversation they are judging.
   */
  async complete(system: string, user: string | readonly CompletionMessage[], options: StreamOptions = {}): Promise<string> {
    let out = "";
    for await (const chunk of this.streamTurn(
      [
        { role: "system", content: system },
        ...(typeof user === "string" ? [{ role: "user", content: user }] : user),
      ],
      undefined,
      options,
    )) {
      out += chunk;
    }
    return this.outcome?.status === "failed" ? `[Error: ${this.outcome.error?.message ?? "model request failed"}]` : out.trim();
  }

  async *streamTurn(
    messages: ApiMessage[],
    tools?: ToolDefinition[],
    options: StreamOptions = {},
  ): AsyncGenerator<string> {
    this.toolCalls = [];
    this.usage = null;
    this.outcome = null;
    this.finishReason = null;
    this.reasoningContent = "";
    this.anthropicContent = [];
    const controller = new AbortController();
    const runtime = currentTask()?.runtime;
    const maxOutputTokens = runtime?.outputLimit === undefined
      ? options.maxOutputTokens ?? (runtime ? DEFAULT_OUTPUT_TOKENS : undefined)
      : Math.min(options.maxOutputTokens ?? runtime.outputLimit, runtime.outputLimit);
    const diagnostic = runtime?.diagnostics ? new DiagnosticRequest(runtime.diagnostics, { role: currentTask()?.depth ? "worker" : "main", ...options.diagnostic }, currentTask()) : undefined;
    if (diagnostic) runtime!.diagnostics!.emit("model_configuration", { request_id: diagnostic.requestId,
      model_config_hash: diagnosticHash({ model: this.model.name, provider: this.provider, intensity: this.intensity, professional: this.professional, temperature: this.temperature, top_p: this.top_p,
        ...(options.minimizeReasoning ? { minimize_reasoning: true } : deepSeekEffort(this.model, this.provider, this.intensity) ?
          { api_reasoning_effort: deepSeekEffort(this.model, this.provider, this.intensity) } : {}) }),
      output_budget: maxOutputTokens ?? null }, currentTask());
    const taskSignal = currentTask()?.signal;
    const release = runtime?.activity();
    const rootAbort = () => controller.abort(taskSignal?.reason);
    taskSignal?.addEventListener("abort", rootAbort, { once: true });
    if (taskSignal?.aborted) rootAbort();
    const abort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    const cancelled = () => controller.signal.aborted || options.cancelled?.() === true;
    const timer = options.cancelled ? setInterval(() => {
      if (options.cancelled?.()) controller.abort();
    }, 100) : null;
    let firstContent = options.onFirstContent;
    const requestOptions = { ...options, ...(diagnostic ? { diagnosticObserver: diagnostic } : {}), maxOutputTokens,
      signal: controller.signal, cancelled, onFirstContent: firstContent ? () => {
        const notify = firstContent;
        firstContent = undefined;
        try { notify?.(); } catch { /* An observer cannot interrupt a model request. */ }
      } : undefined };
    try {
      if (cancelled()) return;
      if (tools && runtime?.plugins) {
        tools = runtime.availableTools(tools);
        const suffix = await runtime.plugins.requestSuffix({ provider:this.provider,model:this.model.name,role:currentTask()?.role ?? "main",toolCount:tools.length });
        if (suffix) {
          messages = messages.map((message,index) => index === 0 && message.role === "system" ? {
            ...message, content:(message.content ?? "") + suffix,
            cachePrefixLength: message.cachePrefixLength ?? message.content?.length,
          } : message);
          runtime.note("plugin_request_suffix",{ suffix });
        }
      }
      if (this.provider === "Anthropic") {
        yield* this.streamAnthropic(messages, tools, requestOptions);
        return;
      }
      yield* this.streamOpenAI(messages, tools, requestOptions);
    } catch (e) {
      const paymentRequired = e instanceof HttpStatusError && e.status === 402;
      const message = paymentRequired ? "The model provider returned HTTP 402. Check the account balance before retrying." : describeError(e);
      runtime?.note("model_failed", { provider: this.provider, model: this.model.name, message, cancelled: cancelled() });
      this.outcome = { status: cancelled() ? "cancelled" : "failed", error: {
        code: e instanceof TaskControlError ? e.code : paymentRequired ? "provider_balance" : "model_error", message,
      } };
      if (!cancelled()) yield `\n[Error: ${message}]`;
    } finally {
      if (!this.outcome && (this.finishReason === "refusal" || this.finishReason === "content_filter")) {
        this.toolCalls = [];
        this.reasoningContent = "";
        this.anthropicContent = [];
        this.outcome = cancelled() ? { status: "cancelled" } : {
          status: "failed", error: { code: "model_refusal", message: this.finishReason === "content_filter"
            ? "The provider filtered the response before completion"
            : "The model declined this request before completing the response" },
        };
      } else if (!this.outcome && ["length", "max_tokens", "model_context_window_exceeded"].includes(this.finishReason ?? "")) {
        this.toolCalls = [];
        const limit = this.finishReason === "model_context_window_exceeded" ? "Model reached its context window limit" : "Model output reached its limit";
        this.outcome = { status: "failed", error: { code: "output_limit", message: `${limit} before completion; no tool calls from this response were executed` } };
      }
      this.outcome ??= { status: cancelled() ? "cancelled" : "completed" };
      diagnostic?.end(this.outcome.status);
      taskSignal?.removeEventListener("abort", rootAbort);
      release?.();
      if (timer) clearInterval(timer);
      options.signal?.removeEventListener("abort", abort);
      controller.abort();
    }
  }

  /**
   * Drive one request, retrying while the failure is transient.
   *
   * A response can be cut off on the very first read — "terminated" when a
   * proxy or the server closes the connection mid-flight — or the request can
   * never leave at all. Nothing has reached the user yet, so re-issuing is
   * invisible and cannot duplicate text; the attempts and the 5s/10s/20s/…
   * backoff live in `retry.ts`.
   *
   * Once a token has been emitted a retry would replay the reply from its
   * beginning, so the error is surfaced instead and the partial text is kept.
   */
  private async *streamOpenAI(
    messages: ApiMessage[],
    tools: ToolDefinition[] | undefined,
    options: StreamOptions,
  ): AsyncGenerator<string> {
    const policy = resolvePolicy(options);
    for (let attempt = 1; ; attempt++) {
      this.toolCalls = [];
      this.usage = null;
      this.finishReason = null;
      this.reasoningContent = "";
      let produced = false;
      const inputTokens = inputTokenBound({ messages, tools });
      try {
        const reservation = currentTask()?.runtime.request(inputTokens, options.maxOutputTokens ?? 4096, options.final, options.diagnostic?.role);
        const attemptOptions = reservation ? { ...options, maxOutputTokens: reservation.outputTokens } : options;
        try {
          for await (const token of this.openAIAttempt(messages, tools, attemptOptions)) {
            produced = true;
            yield token;
          }
          return;
        } finally {
          reservation?.settle((this.usage as UsageInfo | null)?.total ?? inputTokens + reservation.outputTokens);
        }
      } catch (e) {
        if (produced || attempt >= policy.attempts || !isRetriableFailure(e)) throw e;
        if (!(await pauseForRetry(attempt, policy, e, options))) return;
      }
    }
  }

  /**
   * DeepSeek's thinking mode rejects a tools-bearing request when any assistant
   * message in its history carries no `reasoning_content` ("The
   * `reasoning_content` in the thinking mode must be passed back to the API").
   * An empty string is accepted, which is the honest value for a message that
   * predates this turn's thinking: a compressed summary, the planner's plan, an
   * error note or a session saved before this rule existed. Endpoints outside
   * thinking mode must not receive the field at all.
   */
  private wireMessages(messages: ApiMessage[]): ApiMessage[] {
    // Cache hints are transport metadata, never part of the model's transcript.
    messages = messages.map(({ cachePrefixLength: _cachePrefixLength, ...message }) => message);
    if (!modelUsesReasoning(this.provider, this.model)) {
      return messages.map((message) => {
        if (message.role !== "assistant" || message.reasoning_content === undefined) return message;
        const { reasoning_content: _ignored, ...rest } = message;
        return rest;
      });
    }
    return messages.map((message) =>
      message.role === "assistant" && typeof message.reasoning_content !== "string"
        ? { ...message, reasoning_content: "" }
        : message,
    );
  }

  /** A single streaming attempt; see `streamOpenAI` for the retry policy. */
  private async *openAIAttempt(messages: ApiMessage[], tools: ToolDefinition[] | undefined, options: StreamOptions): AsyncGenerator<string> {
    const url = this.model.url.replace(/\/+$/, "") + "/chat/completions";
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.model.api_key}`,
    };
    const payload: Record<string, unknown> = {
      model: this.model.name,
      messages: this.wireMessages(messages),
      ...(options.maxOutputTokens ? completionLimit(this.model, this.provider, options.maxOutputTokens) : {}),
      ...(options.minimizeReasoning ? minimalReasoningParams(this.model, this.provider, this.intensity) : this.professional ? { reasoning_effort: this.intensity } : {
        temperature: this.temperature,
        top_p: this.top_p,
        ...(deepSeekEffort(this.model, this.provider, this.intensity) ? {
          reasoning_effort: deepSeekEffort(this.model, this.provider, this.intensity), thinking: { type: "enabled" },
        } : {}),
      }),
      stream: this.model.supports_streaming !== false,
      ...(this.model.supports_streaming !== false ? { stream_options: { include_usage: true } } : {}),
    };
    if (tools && tools.length) payload.tools = tools;
    const cacheKey = openAIPromptCacheKey(this.model, messages, tools);
    if (cacheKey) payload.prompt_cache_key = cacheKey;
    if (options.jsonOutput && !tools?.length &&
        (this.model.supports_json_output ?? isOfficialEndpoint(this.model, "api.deepseek.com"))) {
      payload.response_format = { type: "json_object" };
    }

    markPromptDispatched(messages);
    const resp = await postStream(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: options.signal,
    }, options.diagnosticObserver);

    if (!resp.ok) {
      // Thrown rather than printed: a 502/503/504/429 is as transient as a
      // reset and deserves the same retries, while a 400/401 must surface at
      // once. `streamTurn` renders the final failure into the transcript.
      const body = await responseText(resp, options, 500).catch(() => "");
      throw new HttpStatusError(resp.status, body.slice(0, 500));
    }
    if (this.model.supports_streaming === false || resp.headers.get("content-type")?.includes("application/json")) {
      const body = await responseJson(resp, options) as {
        choices?: Array<{ finish_reason?: string; message?: { content?: string; reasoning_content?: string; reasoning?: string;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const message = body.choices?.[0]?.message;
      this.finishReason = body.choices?.[0]?.finish_reason ?? null;
      if (!message) throw new Error("endpoint did not return a valid model completion");
      this.reasoningContent = message.reasoning_content ?? message.reasoning ?? "";
      if (this.reasoningContent || message.content || message.tool_calls?.length) options.onFirstContent?.();
      if (this.reasoningContent) options.diagnosticObserver?.content("reasoning");
      if (message.content) options.diagnosticObserver?.content("text");
      if (message.tool_calls?.length) options.diagnosticObserver?.content("tool");
      options.diagnosticObserver?.usageUpdate(body.usage);
      this.toolCalls = (message.tool_calls ?? []).map((call) => ({
        id: call.id, name: call.function.name, arguments: call.function.arguments,
      }));
      if (body.usage) {
        const prompt = body.usage.prompt_tokens ?? 0;
        const completion = body.usage.completion_tokens ?? 0;
        this.usage = { prompt, completion, total: body.usage.total_tokens ?? prompt + completion };
      }
      if (message.content) yield message.content;
      return;
    }
    if (!resp.body) {
      throw new Error("empty response body");
    }

    const toolCallsByIndex: Record<number, ToolCall> = {};
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let stopped = false;

    try {
      while (!stopped) {
        const { done, value } = await readStreamPart(reader, options);
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const raw = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          const line = raw.trim();
          if (!line) continue;
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            stopped = true;
            break;
          }
          let chunk: unknown;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }
          const failure = (chunk as { error?: { message?: string } }).error;
          if (failure) throw new Error(failure.message ?? "Model stream failed");
          const usage = (chunk as { usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } }).usage;
          options.diagnosticObserver?.usageUpdate(usage);
          if (usage) {
            this.usage = {
              prompt: usage.prompt_tokens ?? 0,
              completion: usage.completion_tokens ?? 0,
              total: usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0),
            };
          }
          const choice = (chunk as { choices?: Array<{ delta?: Record<string, unknown>; finish_reason?: string }> }).choices?.[0];
          if (choice?.finish_reason) this.finishReason = choice.finish_reason;
          const delta = choice?.delta ?? {};
          if (delta.content || delta.reasoning_content || delta.reasoning ||
              (Array.isArray(delta.tool_calls) && delta.tool_calls.length)) options.onFirstContent?.();
          if (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls || choice?.finish_reason) markStreamProgress(reader);
          // DeepSeek calls it reasoning_content; other compatible endpoints use
          // the shorter `reasoning`. Neither is part of the visible reply.
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (typeof reasoning === "string" && reasoning) { options.diagnosticObserver?.content("reasoning"); this.reasoningContent += reasoning; }
          const content = delta.content;
          if (typeof content === "string" && content) { options.diagnosticObserver?.content("text"); yield content; }
          const toolCalls = delta.tool_calls as Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }> | undefined;
          if (toolCalls?.length) options.diagnosticObserver?.content("tool");
          if (toolCalls) {
            for (const tc of toolCalls) {
              const i = tc.index ?? 0;
              const entry = (toolCallsByIndex[i] ??= { id: "", name: "", arguments: "" });
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.name = tc.function.name;
              if (tc.function?.arguments) entry.arguments += tc.function.arguments;
            }
          }
        }
      }
    } finally {
      // The consumer may walk away mid-stream (pause, a newer turn taking over,
      // or `[DONE]` arriving before the body ends). Always release the reader so
      // the socket is torn down instead of lingering — leaked streaming bodies
      // are what eventually make every request fail with "fetch failed".
      try {
        await reader.cancel();
      } catch {
        // Already closed / errored; nothing left to release.
      }
    }

    if (!stopped && !this.finishReason) throw new Error("Model stream premature close: missing completion marker");
    this.toolCalls = Object.keys(toolCallsByIndex)
      .map((k) => Number(k))
      .sort((a, b) => a - b)
      .map((k) => toolCallsByIndex[k]);
  }

  /** Anthropic counterpart of `streamOpenAI`, with the same retry policy. */
  private async *streamAnthropic(messages: ApiMessage[], tools: ToolDefinition[] | undefined, options: StreamOptions): AsyncGenerator<string> {
    const policy = resolvePolicy(options);
    for (let attempt = 1; ; attempt++) {
      this.toolCalls = [];
      this.usage = null;
      this.anthropicUsageComplete = false;
      this.finishReason = null;
      this.anthropicContent = [];
      let produced = false;
      const inputTokens = inputTokenBound({ messages, tools });
      try {
        const reservation = currentTask()?.runtime.request(inputTokens, options.maxOutputTokens ?? 4096, options.final, options.diagnostic?.role);
        const attemptOptions = reservation ? { ...options, maxOutputTokens: reservation.outputTokens } : options;
        try {
          for await (const token of this.anthropicAttempt(messages, tools, attemptOptions)) {
            produced = true;
            yield token;
          }
          return;
        } finally {
          // Starting usage can omit the output already generated when the
          // stream is cut off. Keep the conservative reservation in that case.
          const finalUsage = this.anthropicUsageComplete ? this.usage as UsageInfo | null : null;
          reservation?.settle(finalUsage?.total ?? inputTokens + reservation.outputTokens);
        }
      } catch (e) {
        if (produced || attempt >= policy.attempts || !isRetriableFailure(e)) throw e;
        if (!(await pauseForRetry(attempt, policy, e, options))) return;
      }
    }
  }

  /** A single streaming attempt; see `streamAnthropic` for the retry policy. */
  private async *anthropicAttempt(messages: ApiMessage[], tools: ToolDefinition[] | undefined, options: StreamOptions): AsyncGenerator<string> {
    const url = this.model.url.replace(/\/+$/, "") + "/messages";
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-api-key": this.model.api_key,
      "anthropic-version": "2023-06-01",
    };

    const cacheEnabled = isOfficialEndpoint(this.model, "api.anthropic.com");
    const systemMessages: Array<{ type: "text"; text: string; cache_control?: { type: "ephemeral" } }> = [];
    let systemBoundary = -1;
    const chatMessages: Array<{ role: "user" | "assistant"; content: unknown[] }> = [];
    for (const m of messages) {
      if (m.role === "system") {
        if (m.content) {
          const length = m.cachePrefixLength;
          if (cacheEnabled && typeof length === "number" && Number.isInteger(length) && length > 0 && length < m.content.length) {
            systemMessages.push({ type: "text", text: m.content.slice(0, length) });
            systemBoundary = systemMessages.length - 1;
            systemMessages.push({ type: "text", text: m.content.slice(length) });
          } else {
            systemMessages.push({ type: "text", text: m.content });
            if (systemBoundary < 0) systemBoundary = systemMessages.length - 1;
          }
        }
        continue;
      }
      let blocks: unknown[];
      const role = m.role === "assistant" ? "assistant" : "user";
      if (m.role === "tool") {
        blocks = [{ type: "tool_result", tool_use_id: m.tool_call_id, content: m.content ?? "" }];
      } else if (m.role === "assistant" && m.anthropic_content?.length) {
        blocks = m.anthropic_content;
      } else {
        blocks = m.content ? [{ type: "text", text: m.content }] : [];
        for (const raw of m.tool_calls ?? []) {
          const call = raw as { id: string; function: { name: string; arguments: string } };
          let input: unknown;
          try { input = JSON.parse(call.function.arguments); } catch { input = { value: call.function.arguments }; }
          blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input });
        }
      }
      if (!blocks.length) continue;
      const previous = chatMessages.at(-1);
      if (previous?.role === role) previous.content.push(...blocks);
      else chatMessages.push({ role, content: [...blocks] });
    }

    const payload: Record<string, unknown> = {
      model: this.model.name,
      messages: chatMessages,
      max_tokens: options.maxOutputTokens ?? 4096,
      ...(options.minimizeReasoning ? minimalReasoningParams(this.model, this.provider, this.intensity) : this.professional ? { output_config: { effort: this.intensity } } : {
        temperature: this.temperature,
        ...(deepSeekEffort(this.model, this.provider, this.intensity) ? {
          output_config: { effort: deepSeekEffort(this.model, this.provider, this.intensity) }, thinking: { type: "enabled" },
        } : {}),
      }),
      stream: this.model.supports_streaming !== false,
    };
    if (systemMessages.length) payload.system = cacheEnabled ? systemMessages : systemMessages.map(block => block.text).join("\n\n");
    if (tools?.length) payload.tools = tools.map((tool) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
    }));
    const importedBreakpoints = chatMessages.some(message => message.content.some(block =>
      block && typeof block === "object" && "cache_control" in block));
    if (cacheEnabled && !importedBreakpoints) {
      // Three independent reuse levels: tools, static instructions, and the
      // growing conversation. Automatic caching consumes one of four slots.
      // Imported cache policies take precedence: adding our own could exceed
      // four slots or put a short TTL before an imported longer TTL.
      payload.cache_control = { type: "ephemeral" };
      const toolBlocks = payload.tools as Array<Record<string, unknown>> | undefined;
      if (toolBlocks?.length) toolBlocks[toolBlocks.length - 1].cache_control = { type: "ephemeral" };
      if (systemBoundary >= 0) systemMessages[systemBoundary].cache_control = { type: "ephemeral" };
    }

    markPromptDispatched(messages);
    const resp = await postStream(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: options.signal,
    }, options.diagnosticObserver);
    if (!resp.ok) {
      // Thrown rather than printed: a 502/503/504/429 is as transient as a
      // reset and deserves the same retries, while a 400/401 must surface at
      // once. `streamTurn` renders the final failure into the transcript.
      const body = await responseText(resp, options, 500).catch(() => "");
      throw new HttpStatusError(resp.status, body.slice(0, 500));
    }
    if (this.model.supports_streaming === false || resp.headers.get("content-type")?.includes("application/json")) {
      const body = await responseJson(resp, options) as {
        content?: Array<Record<string, unknown>>;
        stop_reason?: string;
        usage?: AnthropicInputUsage & { output_tokens?: number };
      };
      if (!Array.isArray(body.content)) throw new Error("endpoint did not return a valid model completion");
      this.captureAnthropicContent(body.content);
      options.diagnosticObserver?.usageUpdate(body.usage);
      if (this.reasoningContent) options.diagnosticObserver?.content("reasoning");
      if (this.toolCalls.length) options.diagnosticObserver?.content("tool");
      if (body.content.some(block => block.type === "text")) options.diagnosticObserver?.content("text");
      this.finishReason = body.stop_reason ?? null;
      if (body.usage) {
        const prompt = anthropicInputTokens(body.usage);
        const completion = body.usage.output_tokens ?? 0;
        this.usage = { prompt, completion, total: prompt + completion };
        this.anthropicUsageComplete = typeof body.usage.input_tokens === "number" && typeof body.usage.output_tokens === "number";
      }
      for (const block of body.content) if (block.type === "text" && typeof block.text === "string") yield block.text;
      return;
    }
    if (!resp.body) {
      throw new Error("empty response body");
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let stopped = false;
    const blocks: Record<number, Record<string, unknown>> = {};
    const toolArguments: Record<number, string> = {};
    const inputUsage: AnthropicInputUsage = {};
    let outputUsageReported = false;

    try {
      while (!stopped) {
        const { done, value } = await readStreamPart(reader, options);
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const raw = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          const line = raw.trim();
          if (!line || !line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            stopped = true;
            break;
          }
          let chunk: unknown;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }
          const event = chunk as {
            type?: string; index?: number; content_block?: Record<string, unknown>;
            delta?: { text?: string; partial_json?: string; thinking?: string; signature?: string; stop_reason?: string };
            message?: { usage?: AnthropicInputUsage & { output_tokens?: number } };
            usage?: AnthropicInputUsage & { output_tokens?: number };
            error?: { message?: string };
          };
          const type = event.type;
          if (type === "content_block_start" || type === "content_block_delta") outputUsageReported = false;
          if (event.delta?.text || event.delta?.thinking || event.delta?.partial_json || event.content_block || type === "message_stop") markStreamProgress(reader);
          options.diagnosticObserver?.usageUpdate(event.message?.usage ?? event.usage);
          if (event.content_block?.type === "tool_use" || event.delta?.partial_json) options.diagnosticObserver?.content("tool");
          if (event.delta?.thinking || event.content_block?.type === "thinking") options.diagnosticObserver?.content("reasoning");
          if (event.delta?.text || event.content_block?.text) options.diagnosticObserver?.content("text");
          if (event.delta?.stop_reason) this.finishReason = event.delta.stop_reason;
          if (type === "error") throw new Error(event.error?.message ?? "Anthropic stream failed");
          if (type === "message_start") {
            if (event.message?.usage) updateAnthropicInputUsage(inputUsage, event.message.usage);
            const input = anthropicInputTokens(inputUsage);
            const output = event.message?.usage?.output_tokens ?? 0;
            this.usage = { prompt: input, completion: output, total: input + output };
          } else if (type === "message_delta" && event.usage) {
            updateAnthropicInputUsage(inputUsage, event.usage);
            const prompt = anthropicInputTokens(inputUsage);
            const completion = event.usage.output_tokens ?? this.usage?.completion ?? 0;
            this.usage = { prompt, completion, total: prompt + completion };
            outputUsageReported ||= typeof event.usage.output_tokens === "number";
          } else if (type === "content_block_start") {
            blocks[event.index ?? 0] = { ...event.content_block };
            if (event.content_block?.type === "tool_use") toolArguments[event.index ?? 0] = "";
            if (typeof event.content_block?.text === "string" && event.content_block.text) yield event.content_block.text;
          }
          if (type === "content_block_delta") {
            const index = event.index ?? 0;
            const block = blocks[index] ??= { type: "text", text: "" };
            if (event.delta?.text) {
              block.text = String(block.text ?? "") + event.delta.text;
              yield event.delta.text;
            }
            if (event.delta?.partial_json) toolArguments[index] = (toolArguments[index] ?? "") + event.delta.partial_json;
            if (event.delta?.thinking) {
              block.thinking = String(block.thinking ?? "") + event.delta.thinking;
              this.reasoningContent += event.delta.thinking;
            }
            if (event.delta?.signature) block.signature = String(block.signature ?? "") + event.delta.signature;
          } else if (type === "message_stop") {
            stopped = true;
            break;
          }
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Already closed / errored; nothing left to release.
      }
    }
    if (!stopped) throw new Error("Anthropic stream premature close: missing message_stop");
    this.anthropicUsageComplete = outputUsageReported && typeof inputUsage.input_tokens === "number";
    const content = Object.keys(blocks).map(Number).sort((a, b) => a - b).map((index) => {
      const block = blocks[index];
      if (block.type === "tool_use") {
        const raw = toolArguments[index];
        if (raw) {
          try { block.input = JSON.parse(raw); } catch { block.input = { value: raw }; }
        }
      }
      return block;
    });
    this.captureAnthropicContent(content);
  }

  private captureAnthropicContent(blocks: Array<Record<string, unknown>>): void {
    this.anthropicContent = blocks;
    this.reasoningContent = blocks.filter((block) => block.type === "thinking").map((block) => String(block.thinking ?? "")).join("");
    this.toolCalls = blocks.filter((block) => block.type === "tool_use").map((block) => ({
      id: String(block.id ?? ""), name: String(block.name ?? ""), arguments: JSON.stringify(block.input ?? {}),
    }));
  }
}
