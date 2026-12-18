import { createHash, randomUUID } from "node:crypto";
import { loadKiroServiceAuth, refreshExpiredKiroAuth } from "./auth.mjs";
import { decodeEventStream } from "./eventstream.mjs";
import { kiroEffortFields, kiroOutputLimit, kiroThinkingConfig } from "./effort.mjs";
import {
  abortableRequest, defaultFetch, fetchWithRetry, isPermanentServiceError, isTransientNetworkError, isTransientStatus,
  requestScope, retryAfterMs, retryOperation, retryPolicy,
} from "./network.mjs";
import { kiroCliServiceHeaders, kiroEndpoint as endpointFor } from "./wire.mjs";

export { endpointFor };

// Native ChatResponseStream union error members, named by `:exception-type`
// on exception frames or by `:event-type` when sent as event variants.
const STREAM_ERRORS = new Map([
  ["error", "InternalServerException"],
  ["throttlingError", "ThrottlingException"],
  ["validationError", "ValidationException"],
  ["serviceUnavailableError", "ServiceUnavailableException"],
]);

export class KiroHttpError extends Error {
  constructor(message, { status, code, reason, retryAfter, stopDetails } = {}) {
    super(message);
    this.name = "KiroHttpError";
    this.status = status;
    this.code = code;
    this.reason = reason;
    if (stopDetails) this.stopDetails = stopDetails;
    this.retryAfterMs = retryAfter;
  }
}

const INPUT_TOO_LONG = "Input is too long";
const CONTENT_LENGTH_EXCEEDS_THRESHOLD = "CONTENT_LENGTH_EXCEEDS_THRESHOLD";
const TOKEN_OVERFLOW = /\b(?:input is too long for (?:the )?requested model|prompt is too long|(?:exceeds?|above) (?:the )?(?:model(?:'s)? )?(?:context window|token limit)|(?:(?:model[_ ])?context[_ ](?:window|length)|token[_ ]limit)[_ ]exceeded|exceeds? the limit of \d+ tokens?|too many tokens|maximum context length|input token count.*exceeds)\b/i;
const TOOL_RESULT_MAX_BYTES = 800_000;
const TOOL_RESULT_SHRUNK_BYTES = 25_000;
const BUDGET_BASE_BYTES = 850_000;
const BUDGET_BASE_TOKENS = 200_000;
const UTF8 = new TextEncoder();
const CONTINUATION_PROMPT = "Please proceed with the task.";
const CURRENT_TOOL_RESULT_IMAGE = "(see attached image)";
const HISTORICAL_IMAGE = "(image omitted from history)";
const READ_TOOLS = new Set(["read", "read_file", "read_files"]);
const READ_IN_CONTEXT = "[Read already in context]";
const IMAGE_FORMATS = new Map([
  ["image/jpeg", "jpeg"], ["image/jpg", "jpeg"], ["image/png", "png"],
  ["image/gif", "gif"], ["image/webp", "webp"],
]);

function contextOverflow(detail, properties) {
  const error = new KiroHttpError(`Kiro prompt is too long${detail ? `: ${detail}` : "."}`, properties);
  error.contextOverflow = true;
  return error;
}

function isOverflowRejection(code, reason, body) {
  return reason === CONTENT_LENGTH_EXCEEDS_THRESHOLD ||
    (typeof code === "string" && code.split("#").at(-1) === CONTENT_LENGTH_EXCEEDS_THRESHOLD) ||
    body.includes(INPUT_TOO_LONG);
}

const isKiroHttpMessage = (message, provider) => message.provider === provider && message.api === "kiro-cli-http";

function textContent(message, provider) {
  if (typeof message.content === "string") return message.content.toWellFormed();
  const text = [];
  for (const block of message.content ?? []) {
    if (block.type === "text") text.push(block.text);
    else if (block.type === "image" && message.role !== "assistant") continue;
    else if (!["toolCall", "thinking", "redactedThinking"].includes(block.type)) {
      throw new KiroHttpError(
        `Kiro HTTP transport cannot forward ${block.type} content.`,
      );
    }
  }
  // Kiro HTTP text blocks split by reasoning phases were one native text stream.
  return text.join(message.role === "assistant" && isKiroHttpMessage(message, provider) ? "" : "\n").toWellFormed();
}

// Historical images are never encoded or validated; only the current turn carries bytes.
function collectImages(message, output) {
  if (!Array.isArray(message.content)) return false;
  let found = false;
  for (const block of message.content) {
    if (block.type !== "image") continue;
    if (!output) return true;
    const format = typeof block.mimeType === "string" && IMAGE_FORMATS.get(block.mimeType.toLowerCase());
    if (!format) throw new KiroHttpError(`Kiro does not support image type: ${block.mimeType}`);
    found = true;
    output.push({ format, source: { bytes: block.data } });
  }
  return found;
}

function truncateToolText(text, totalBytes, limit) {
  if (totalBytes <= limit) return text;
  const marker = (keptBytes) =>
    `\n\n[Tool result truncated: only the first ${keptBytes} of ${totalBytes} UTF-8 bytes were sent. Re-run the tool with a narrower scope if the omitted part is needed.]`;
  // Reserve room for the marker's widest kept-byte count. encodeInto never splits a code point.
  const { read, written } = UTF8.encodeInto(text, new Uint8Array(limit - marker(limit).length));
  return text.slice(0, read) + marker(written);
}

const isReadPath = (path) => typeof path === "string" && path.length > 0;

function elideRepeatedRead(reads, call, message, result) {
  if (message.isError || (message.toolName != null && message.toolName !== call.name) ||
    message.prunedAt != null || message.collapsedStub || message.details?.truncation?.truncated ||
    (Array.isArray(message.content) && message.content.some((block) => block.type !== "text")) ||
    result.fullBytes <= READ_IN_CONTEXT.length || result.fullBytes > TOOL_RESULT_MAX_BYTES) return;
  const args = call.arguments;
  if (call.name === "read_files") {
    if (!Array.isArray(args?.paths) || !args.paths.length || !args.paths.every(isReadPath)) return;
  } else if (!isReadPath(args?.path)) return;

  // Keep inline OMP selectors, ordered path lists and every range/option.
  // Compare the actual text separately rather than serializing it into the key.
  const key = JSON.stringify([call.name, Object.keys(args).sort().map((name) => [name, args[name]])]);
  const previous = reads.get(key);
  if (previous?.full === result.full) {
    previous.nextRead = result;
    result.part.text = READ_IN_CONTEXT;
  }
  reads.set(key, result);
}

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

function enforceRequestBudget({ body, contextWindow, historicalResults, currentResults }) {
  const { history, currentMessage: { userInputMessage: current } } = body.conversationState;
  const tokens = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : BUDGET_BASE_TOKENS;
  const limit = Math.floor(BUDGET_BASE_BYTES * (tokens / BUDGET_BASE_TOKENS));
  // Match Kiro's conversation budget: history, current text, images, and tool result text.
  let total = jsonBytes(history) + jsonBytes(current.content) + jsonBytes(current.images ?? []);
  for (const { part } of currentResults) total += jsonBytes(part.text);
  if (total <= limit) return;
  for (const results of [historicalResults, currentResults]) {
    for (const result of results) {
      if (result.shrunk || result.fullBytes <= TOOL_RESULT_SHRUNK_BYTES) continue;
      // If the only full copy must shrink, promote the next occurrence. Its
      // restored bytes cancel the old full copy, so the net loss is just the
      // notice. This also holds if continuation forces another budgeting pass.
      const before = jsonBytes((result.nextRead ?? result).part.text);
      if (result.nextRead) result.nextRead.part.text = result.full;
      result.part.text = truncateToolText(result.full, result.fullBytes, TOOL_RESULT_SHRUNK_BYTES);
      result.shrunk = true;
      total += jsonBytes(result.part.text) - before;
      if (total <= limit) return;
    }
  }
  throw contextOverflow(`request exceeds the local limit of ${limit} UTF-8 bytes`);
}

function conversationId(sessionId) {
  if (!sessionId) return randomUUID();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId))
    return sessionId;
  // Stable RFC 4122 UUIDv5 in the DNS namespace for arbitrary OMP session IDs.
  const hash = createHash("sha1")
    .update(Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex"))
    .update(`omp-kiro:${sessionId}`)
    .digest();
  hash[6] = (hash[6] & 15) | 0x50;
  hash[8] = (hash[8] & 63) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Native reasoning is replayed only to the model that produced and signed it.
// Kiro carries one scalar per assistant message: the last complete phase.
function replayableReasoning(message, model, provider, route) {
  if (!isKiroHttpMessage(message, provider) || message.model !== model ||
    // A pooled turn replays only reasoning its own account profile produced.
    (route !== undefined && message.kiroRoute !== route) ||
    message.stopReason === "error" || message.stopReason === "aborted" ||
    (message.upstreamModel != null && message.upstreamModel !== model) ||
    !Array.isArray(message.content)) return undefined;
  const block = message.content.findLast(({ type }) => type === "thinking" || type === "redactedThinking");
  if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking &&
    typeof block.thinkingSignature === "string" && block.thinkingSignature)
    return { reasoningText: { text: block.thinking, signature: block.thinkingSignature } };
  if (block?.type === "redactedThinking" && typeof block.data === "string" && block.data)
    return { redactedContent: block.data };
}

// Native Kiro CLI placeholder (tool_index.json `dummy`). The backend rejects
// history tool uses whose names are absent from the current specifications.
const PLACEHOLDER_TOOL = {
  name: "dummy",
  description: "This is a dummy tool. If you are seeing this that means the tool associated with this tool call is not in the list of available tools. This could be because a wrong tool name was supplied or the list of tools has changed since the conversation has started. Do not show this when user asks you to list tools.",
  inputSchema: { json: { type: "object", properties: {}, required: [] } },
};

const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Kiro rejects other providers' tool IDs (for example Codex `call_…|fc_…`)
// with "Invalid tool use format". Map calls and results identically.
function wireToolUseId(id) {
  const value = String(id ?? "");
  if (TOOL_USE_ID.test(value)) return value;
  const hash = createHash("sha256").update(value).digest("base64url").slice(0, 16);
  return `${value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 47)}_${hash}`;
}

const hasAssistantText = (message) => typeof message.content === "string"
  ? message.content.length > 0
  : (message.content ?? []).some((block) => block.type === "text" && block.text);

/**
 * OMP's own Kiro provider repairs the transcript before grouping turns
 * (`transformMessages`); Kiro rejects unanswered tool uses and stray results.
 * Every tool call gets exactly one result before the next assistant turn,
 * pulled from later in the transcript or synthesized; turns with neither
 * text nor tool calls are dropped; results without an open call are dropped,
 * or kept as a stale note when no call is waiting.
 */
function pairToolResults(messages) {
  const results = new Map();
  messages.forEach((message, index) => {
    if (message.role !== "toolResult") return;
    if (!results.has(message.toolCallId)) results.set(message.toolCallId, []);
    results.get(message.toolCallId).push({ index, message, used: false });
  });
  const called = new Set(messages.flatMap((message) => message.role === "assistant" && Array.isArray(message.content)
    ? message.content.filter((block) => block.type === "toolCall").map((block) => block.id) : []));
  const output = [];
  const readCalls = new Map();
  const appendResult = (call, message) => {
    // A later assistant turn may reuse this ID with different arguments.
    if (READ_TOOLS.has(call.name)) readCalls.set(output.length, call);
    output.push(message);
  };
  let pending = [];
  const flush = () => {
    for (const { call, aborted, after } of pending) {
      const entry = results.get(call.id)?.find((result) => !result.used && result.index > after);
      if (entry) entry.used = true;
      appendResult(call, entry?.message ?? {
        role: "toolResult", toolCallId: call.id, toolName: call.name,
        content: aborted ? "aborted" : "No result provided", isError: true,
      });
    }
    pending = [];
  };
  messages.forEach((message, index) => {
    if (message.role === "assistant") {
      flush();
      const calls = typeof message.content === "string"
        ? [] : (message.content ?? []).filter((block) => block.type === "toolCall");
      if (!calls.length && !hasAssistantText(message)) return;
      output.push(message);
      const aborted = message.stopReason === "error" || message.stopReason === "aborted";
      pending = calls.map((call) => ({ call, aborted, after: index }));
    } else if (message.role === "toolResult") {
      const entry = results.get(message.toolCallId).find((result) => result.index === index);
      if (entry.used) return;
      const slot = pending.findIndex(({ call }) => call.id === message.toolCallId);
      if (slot >= 0) {
        entry.used = true;
        appendResult(pending[slot].call, message);
        pending.splice(slot, 1);
      } else if (!pending.length && !called.has(message.toolCallId)) {
        // Compaction can drop a call but keep its result: keep what the tool returned as plain user text.
        const text = textContent(message).trim();
        if (text)
          output.push({
            role: "user",
            content: `<stale-tool-result tool="${message.toolName ?? ""}" id="${message.toolCallId}"${message.isError ? " is-error=\"true\"" : ""}>\n${text}\n</stale-tool-result>`,
          });
      }
    } else output.push(message);
  });
  flush();
  return { transcript: output, readCalls };
}

function prepareHttpRequest(options) {
  const { model, context, contextWindow, cwd, sessionId, provider = "kiro-http", route, modelRequestFieldsSchema } = options;
  const additionalModelRequestFields = kiroEffortFields(modelRequestFieldsSchema, options);
  const messages = [];
  const { transcript, readCalls } = pairToolResults(context.messages);
  const reads = new Map();
  const historicalResults = [];
  const currentResults = [];
  const historicalImageUsers = new Set();
  const currentImages = [];
  const toolImages = [];
  const lastAssistant = transcript.findLastIndex((message) => message.role === "assistant");
  let currentUserHasImages = false;
  const advertised = new Set((context.tools ?? []).map((tool) => tool.name));
  let placeholderUsed = false;
  const systemPrompt = Array.isArray(context.systemPrompt)
    ? context.systemPrompt.join("\n\n")
    : context.systemPrompt;
  const userMessage = (content = "") => ({ content, modelId: model, origin: "KIRO_CLI" });
  for (const [index, message] of transcript.entries()) {
    const isCurrent = index > lastAssistant;
    const content = textContent(message, provider);
    if (message.role === "user" || message.role === "developer") {
      const input = message.role === "developer"
        ? `[Developer instructions at conversation message ${index + 1}]\n${content}`
        : content;
      let previous = messages.at(-1)?.userInputMessage;
      if (previous) previous.content += `${previous.content && input ? "\n\n" : ""}${input}`;
      else {
        previous = userMessage(input);
        messages.push({ userInputMessage: previous });
      }
      if (collectImages(message, isCurrent ? currentImages : undefined)) {
        if (isCurrent) currentUserHasImages = true;
        else historicalImageUsers.add(previous);
      }
    } else if (message.role === "assistant") {
      const toolUses =
        typeof message.content === "string"
          ? []
          : (message.content ?? [])
              .filter((block) => block.type === "toolCall")
              .map((block) => {
                // OMP may dispatch unadvertised names (device routes) or answer
                // them as not found; history must still reference a sent spec.
                const known = advertised.has(block.name);
                if (!known) placeholderUsed = true;
                return {
                  toolUseId: wireToolUseId(block.id),
                  name: known ? block.name : PLACEHOLDER_TOOL.name,
                  input: block.arguments,
                };
              });
      const reasoningContent = replayableReasoning(message, model, provider, route);
      // Kiro history opens on a user turn.
      if (!messages.length) messages.push({ userInputMessage: userMessage() });
      const previous = messages.at(-1)?.assistantResponseMessage;
      if (previous) {
        previous.content += `${previous.content && content ? "\n\n" : ""}${content}`;
        if (toolUses.length) previous.toolUses = [...(previous.toolUses ?? []), ...toolUses];
        if (reasoningContent) previous.reasoningContent = reasoningContent;
        else delete previous.reasoningContent;
      } else {
        messages.push({
          assistantResponseMessage: {
            content,
            ...(toolUses.length ? { toolUses } : {}),
            ...(reasoningContent ? { reasoningContent } : {}),
          },
        });
      }
    } else if (message.role === "toolResult") {
      let previous = messages.at(-1)?.userInputMessage;
      if (!previous) {
        previous = userMessage();
        messages.push({ userInputMessage: previous });
      }
      previous.userInputMessageContext ??= {};
      previous.userInputMessageContext.toolResults ??= [];
      const imageOnly = collectImages(message, isCurrent ? toolImages : undefined) && !content;
      const full = content || (imageOnly ? (isCurrent ? CURRENT_TOOL_RESULT_IMAGE : HISTORICAL_IMAGE) : "");
      const fullBytes = Buffer.byteLength(full, "utf8");
      const part = { text: truncateToolText(full, fullBytes, TOOL_RESULT_MAX_BYTES) };
      const result = { part, full, fullBytes, imageOnly };
      const read = readCalls.get(index);
      if (read) elideRepeatedRead(reads, read, message, result);
      (isCurrent ? currentResults : historicalResults).push(result);
      previous.userInputMessageContext.toolResults.push({
        toolUseId: wireToolUseId(message.toolCallId),
        content: [part],
        status: message.isError ? "error" : "success",
      });
    } else {
      throw new KiroHttpError(`Unsupported Kiro HTTP message role: ${message.role}`);
    }
  }
  // A turn can end on an assistant answer (OMP continuing a task) or on
  // developer reminders after it; Kiro still needs a current user input.
  if (!messages.length || messages.at(-1).assistantResponseMessage) messages.push({ userInputMessage: userMessage() });
  const currentMessage = messages.pop();
  const current = currentMessage.userInputMessage;
  for (const user of historicalImageUsers) if (!user.content) user.content = HISTORICAL_IMAGE;
  const imageOnlyCurrentUser = currentUserHasImages && !current.content;
  if (systemPrompt) {
    // GenerateAssistantResponse rejects the feature-gated top-level systemPrompt
    // for ordinary accounts. Preserve host instructions in supported user text,
    // once before history, without inventing an assistant acknowledgement.
    const firstInput = messages.find((message) => message.userInputMessage)?.userInputMessage ?? current;
    firstInput.content = `[System instructions]\n${systemPrompt}\n\n${firstInput.content}`;
  }
  for (const { userInputMessage: input } of messages)
    if (input && !input.content.trim() && !input.userInputMessageContext?.toolResults?.length)
      input.content = CONTINUATION_PROMPT;
  const historicalImageContent = imageOnlyCurrentUser ? current.content + HISTORICAL_IMAGE : undefined;
  if (!current.content.trim() && !currentResults.length) current.content = CONTINUATION_PROMPT;
  for (const image of toolImages) currentImages.push(image);
  if (currentImages.length) current.images = currentImages;
  current.userInputMessageContext ??= {};
  const tools = (context.tools ?? []).map((tool) => ({
    toolSpecification: {
      name: tool.name,
      description: tool.description,
      inputSchema: { json: tool.parameters },
    },
  }));
  if (placeholderUsed && !advertised.has(PLACEHOLDER_TOOL.name))
    tools.push({ toolSpecification: PLACEHOLDER_TOOL });
  if (tools.length) current.userInputMessageContext.tools = tools;
  if (cwd) {
    current.userInputMessageContext.additionalContext = [
      {
        name: "workspace",
        description: "The working directory; the host executes requested tools.",
        innerContext: cwd,
      },
    ];
  }
  const id = conversationId(sessionId);
  const body = {
    ...(additionalModelRequestFields === undefined ? {} : { additionalModelRequestFields }),
    conversationState: {
      conversationId: id,
      rootConversationId: id,
      agentTaskType: "vibe",
      chatTriggerType: "MANUAL",
      history: messages,
      currentMessage,
    },
  };
  const prepared = { body, contextWindow, historicalResults, currentResults, historicalImageContent };
  enforceRequestBudget(prepared);
  return prepared;
}

export function buildHttpRequest(options) {
  return prepareHttpRequest(options).body;
}

function safeMessage(value, auth) {
  let message = typeof value === "string" ? value : "Kiro request failed";
  for (const secret of [auth.access_token, auth.refresh_token, auth.profile_arn]) {
    if (secret) message = message.replaceAll(secret, "[redacted]");
  }
  return message.slice(0, 2000);
}

function finalUsage(tokens, contextTokens, credits) {
  if (!tokens && contextTokens === undefined && credits === undefined) return undefined;
  const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, totalTokens } = tokens ?? {};
  return {
    input, output, cacheRead, cacheWrite,
    totalTokens: totalTokens ?? input + output + cacheRead + cacheWrite,
    ...(!tokens ? { tokensMissing: true } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(credits !== undefined ? { credits: { cost: credits } } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function reportedUsage(tokens, previous) {
  if (!tokens || typeof tokens !== "object") return previous;
  const fields = {
    input: tokens.uncachedInputTokens,
    output: tokens.outputTokens,
    cacheRead: tokens.cacheReadInputTokens,
    cacheWrite: tokens.cacheWriteInputTokens,
    totalTokens: tokens.totalTokens,
  };
  const reported = Object.entries(fields).filter(([, value]) => Number.isFinite(value) && value >= 0);
  return reported.length ? { ...previous, ...Object.fromEntries(reported) } : previous;
}

function refusalError(refusal, auth) {
  const stopDetails = {
    type: "refusal",
    ...(typeof refusal?.category === "string" ? { category: safeMessage(refusal.category, auth) } : {}),
    ...(typeof refusal?.explanation === "string" ? { explanation: safeMessage(refusal.explanation, auth) } : {}),
  };
  return new KiroHttpError(`Kiro refused the response${stopDetails.explanation ? `: ${stopDetails.explanation}` : "."}`, {
    code: "ContentFiltered", stopDetails,
  });
}

function reportedStop(data, auth) {
  if (typeof data.stopReason !== "string")
    throw new KiroHttpError("Invalid Kiro stop reason.", { code: "InvalidStopReason" });
  switch (data.stopReason.toLowerCase()) {
    case "end_turn":
    case "stop":
      return "stop";
    case "max_tokens":
    case "length":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "toolUse";
    case "content_filtered":
    case "refusal":
      return "refusal";
    case "pause_turn":
      throw new KiroHttpError("Kiro paused the response; native paused-turn resumption is not supported.", {
        code: "PausedTurn",
      });
    case "compaction_required_for_model_handoff":
      throw new KiroHttpError("Kiro requires conversation compaction before a model handoff; compact the conversation explicitly.", {
        code: "CompactionRequired",
      });
    default:
      throw new KiroHttpError(`Kiro reported an unsupported stop reason: ${safeMessage(data.stopReason, auth)}`, {
        code: "UnsupportedStopReason",
      });
  }
}

function runtimeRetryAfterMs(response, data) {
  // The native Smithy header/payload is milliseconds, unlike HTTP Retry-After.
  const native = response.headers.get("x-amzn-kiro-ratelimit-retry-after");
  const delays = [
    retryAfterMs(response.headers),
    data?.retryAfterMilliseconds,
    native !== null && /^\s*\d+(?:\.\d+)?\s*$/.test(native) ? Number(native) : undefined,
  ].filter((value) => Number.isFinite(value) && value >= 0);
  return delays.length ? Math.max(...delays) : undefined;
}

async function httpResponseError(response, auth, signal) {
  const status = response.status;
  let text = "";
  let data;
  try {
    text = await abortableRequest(() => response.text(), signal);
    data = JSON.parse(text);
  } catch {
    // Plain-text and empty responses carry no structured error metadata.
  }
  const code = data?.__type ?? data?.code ?? response.headers.get("x-amzn-errortype");
  const message = data?.message ?? data?.Message;
  const details = {
    status,
    code: safeMessage(code ?? "HttpError", auth),
    reason: typeof data?.reason === "string" ? safeMessage(data.reason, auth) : undefined,
  };
  if (status === 413) {
    // A generic 413 is a byte/media limit, not evidence of token exhaustion.
    // Do not echo its body to the host's looser overflow classifier.
    const description = typeof message === "string" ? message : text;
    if (isOverflowRejection(code, data?.reason, "") ||
        TOKEN_OVERFLOW.test(code ?? "") || TOKEN_OVERFLOW.test(data?.reason ?? "") ||
        TOKEN_OVERFLOW.test(description) || /^Input is too long\.?$/i.test(description.trim()))
      return contextOverflow(undefined, details);
    return new KiroHttpError("Kiro rejected the request size (HTTP 413). Reduce attachment or request bytes.", details);
  }
  if (isOverflowRejection(code, data?.reason, text) ||
    (typeof message === "string" && message.includes(INPUT_TOO_LONG))) {
    // Do not include HTTP status or untrusted body text in OMP's overflow evidence.
    return contextOverflow(undefined, details);
  }
  return new KiroHttpError(
    `Kiro HTTP ${status}${code ? ` (${safeMessage(code, auth)})` : ""}: ${safeMessage(message, auth)}`,
    { ...details, retryAfter: runtimeRetryAfterMs(response, data) },
  );
}

const PROFILE_LIMITS = new Set([
  "HOURLY_REQUEST_COUNT", "DAILY_REQUEST_COUNT", "WEEKLY_REQUEST_COUNT", "MONTHLY_REQUEST_COUNT",
  "USAGE_LIMIT_REACHED", "OVERAGE_REQUEST_LIMIT_EXCEEDED",
]);

export function isTransientHttpError(error) {
  if (error?.contextOverflow) return false;
  if (isTransientNetworkError(error)) return true;
  if (!(error instanceof KiroHttpError)) return false;
  if (isPermanentServiceError(error.code, error.message)) return false;
  if (PROFILE_LIMITS.has(error.reason) || error.reason === "CONVERSATION_LIMIT_EXCEEDED") return false;
  return isTransientStatus(error.status) ||
    ["InternalServerException", "ServiceUnavailableException", "ThrottlingException"]
      .includes(error.code?.split("#").at(-1));
}

/** An unbilled rejection by this account profile's credits or request limit. */
export function isKiroQuotaError(error) {
  if (!(error instanceof KiroHttpError) || error.metered || error.contextOverflow || error.stopDetails ||
    error.reason === "CONVERSATION_LIMIT_EXCEEDED") return false;
  if (PROFILE_LIMITS.has(error.reason)) return true;
  return error.status === 402 || /quota|usage[_-]?limit|credit|payment/i.test(error.code ?? "") ||
    /quota|monthly.*limit|insufficient.*credit|payment required/i.test(error.message);
}

function continueHttpRequest(prepared, text) {
  const state = prepared.body.conversationState;
  const current = state.currentMessage.userInputMessage;
  // Move accepted input/results once. Images and tool specifications belong
  // only on the current turn; failed response tool calls never enter history.
  const { toolResults, ...userInputMessageContext } = current.userInputMessageContext ?? {};
  delete current.images;
  if (prepared.historicalImageContent !== undefined) current.content = prepared.historicalImageContent;
  if (toolResults) current.userInputMessageContext = { toolResults };
  else delete current.userInputMessageContext;
  state.history.push(state.currentMessage, { assistantResponseMessage: { content: text } });
  for (const result of prepared.currentResults) {
    if (result.imageOnly) result.part.text = HISTORICAL_IMAGE;
    prepared.historicalResults.push(result);
  }
  prepared.currentResults = [];
  prepared.historicalImageContent = undefined;
  state.currentMessage = {
    userInputMessage: {
      content: "Continue your response exactly where it stopped. Do not repeat already provided text or completed tools.",
      modelId: current.modelId,
      origin: current.origin,
      userInputMessageContext,
    },
  };
  enforceRequestBudget(prepared);
}

// Discovery and credential refresh can have a larger finite budget. Inference
// gets at most one retry, even when the environment permits more for metadata.
export function generationAttempts(retry) {
  return Math.min(2, retryPolicy(retry).maxAttempts);
}

export function createHttpTransport({
  fetchImpl = defaultFetch,
  authProvider = loadKiroServiceAuth,
  provider,
  route,
  retry,
  idleTimeoutMs,
} = {}) {
  return async function runHttpTurn({
    model, context, contextWindow, cwd, signal, onText = () => {}, onReasoning = () => {}, sessionId, retry: turnRetry,
    onRestart, continuePartial = false, onRetry, onAttempt, acceptEmptyResponse = false,
    modelRequestFieldsSchema, reasoning, disableReasoning, forceReasoningOff, hideThinkingSummary, maxTokens, modelMaxTokens,
  }) {
    signal?.throwIfAborted();
    const prepared = prepareHttpRequest({
      model, context, contextWindow, cwd, sessionId, provider, route, modelRequestFieldsSchema,
      reasoning, disableReasoning, forceReasoningOff, hideThinkingSummary, maxTokens, modelMaxTokens,
    });
    const { body } = prepared;
    if (continuePartial && onRestart)
      throw new KiroHttpError("Choose committed-text continuation or provisional-text restart, not both.");
    const policy = turnRetry ?? retry;
    const maxAttempts = generationAttempts(policy);
    let auth = await authProvider({ signal, fetchImpl, retry: policy });
    signal?.throwIfAborted();
    if (auth.kind !== "api-key" && auth.profile_arn) body.profileArn = auth.profile_arn;
    let requestBody = JSON.stringify(body);
    let attempt = 0;
    let attemptText = "";
    let outputStarted = false;
    let metered = false;
    return retryOperation(async () => {
      // Refresh can itself wait through an outage; do it outside socket timeout.
      auth = await refreshExpiredKiroAuth(auth, { signal, fetchImpl, retry: policy, authProvider });
      const request = requestScope(signal, idleTimeoutMs);
      // OMP blocks owned by this attempt. A new attempt never reuses or re-signs them.
      const reasoningBlocks = [];
      let thinking;
      let tokens;
      let credits;
      let upstreamModel;
      let dispatched = false;
      let completed = false;
      let httpStatus;
      let contextTokens;
      let responseId;
      let refusal;
      const calls = new Map();
      let stoppedCalls = 0;
      let stopReason;
      let outputEnded = false;
      const finish = () => {
        // A length stop invalidates the entire handoff, including earlier parallel calls.
        const toolCalls = stopReason === "length" ? [] : [...calls.values()].map((call) => {
          if (!call.stopped || !call.name)
            throw new KiroHttpError("Kiro returned an incomplete tool call.");
          return { type: "toolCall", id: call.id, name: call.name, arguments: call.arguments };
        });
        if (stopReason === "toolUse" && !toolCalls.length)
          throw new KiroHttpError("Kiro reported TOOL_USE without a tool call.", { code: "InvalidToolStop" });
        if (!toolCalls.length && !/\S/.test(attemptText) && !(acceptEmptyResponse && stopReason === "stop")) {
          if (metered)
            throw new KiroHttpError("Kiro returned no usable metered response.", { code: "EmptyMeteredResponse" });
          throw new KiroHttpError("Kiro returned no final text or tool calls.", { code: "EmptyResponse" });
        }
        endThinking();
        const usage = finalUsage(tokens, contextTokens, credits);
        completed = true;
        return {
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(usage ? { usage } : {}),
          ...(responseId ? { responseId: safeMessage(responseId, auth) } : {}),
          ...(upstreamModel ? { upstreamModel } : {}),
          stopReason: toolCalls.length ? "toolUse" : stopReason ?? "stop",
        };
      };
      const endThinking = () => {
        if (!thinking) return;
        const block = thinking;
        thinking = undefined;
        onReasoning({ type: "end", block });
      };
      try {
      const response = await abortableRequest(() => {
        const url = endpointFor(auth);
        const headers = kiroCliServiceHeaders("GenerateAssistantResponse", auth.access_token, { attempt: ++attempt, maxAttempts });
        dispatched = true;
        return fetchImpl(url, { method: "POST", redirect: "error", signal: request.signal, headers, body: requestBody });
      }, request.signal);
      httpStatus = response.status;
      request.touch();
      if (!response.ok) throw await httpResponseError(response, auth, request.signal);
      responseId = response.headers.get("x-amzn-requestid") ?? response.headers.get("x-amz-request-id");
      for await (const { headers, data } of decodeEventStream(response.body, request.signal, request.touch)) {
        const kind = headers[":message-type"];
        const event = headers[":event-type"];
        // An unknown unit or malformed amount still rules out *any* further attempt.
        if (kind === "event" && event === "meteringEvent") metered = true;
        if (!data || typeof data !== "object" || Array.isArray(data))
          throw new KiroHttpError("Invalid Kiro event payload.", { code: "InvalidEvent" });
        if (kind === "exception" || kind === "error" || (kind === "event" && STREAM_ERRORS.has(event))) {
          // Exception frames name the union member (`:exception-type: error` is
          // InternalServerException, for example transient model overload).
          const type = headers[":exception-type"] ?? headers[":error-code"];
          const code = STREAM_ERRORS.get(type ?? event) ?? type ?? data.code ?? data.__type ?? "StreamError";
          const message = data.message ?? data.Message ?? headers[":error-message"];
          if (isOverflowRejection(code, data.reason, JSON.stringify(data)) ||
            (typeof message === "string" && message.includes(INPUT_TOO_LONG))) {
            throw contextOverflow(undefined, { code: safeMessage(code, auth) });
          }
          throw new KiroHttpError(
            `Kiro ${safeMessage(code, auth)}: ${safeMessage(message, auth)}`,
            {
              code: safeMessage(code, auth),
              reason: typeof data.reason === "string" ? safeMessage(data.reason, auth) : undefined,
              retryAfter: runtimeRetryAfterMs(response, data),
            },
          );
        }
        if (kind !== "event") throw new KiroHttpError("Invalid Kiro event-stream message type.");
        const metadata = event === "metadataEvent" || event === "initial-response";
        if (metadata) {
          tokens = reportedUsage(data.tokenUsage, tokens);
          if (typeof data.requestId === "string" && data.requestId) responseId = data.requestId;
        }
        const canStop = metadata || event === "assistantResponseEvent";
        const reason = canStop && data.stopReason !== undefined ? reportedStop(data, auth) : undefined;
        if (reason === "refusal" || (canStop && data.stopDetails?.refusal))
          refusal = refusalError(data.stopDetails?.refusal, auth);
        // Drain trailing usage frames after a classifier refusal, but publish no more output.
        if (refusal && event !== "meteringEvent" && event !== "contextUsageEvent") continue;
        if (event === "assistantResponseEvent") {
          if (data.content !== undefined && typeof data.content !== "string")
            throw new KiroHttpError("Invalid Kiro assistant content.", { code: "InvalidEvent" });
          if (typeof data.modelId === "string" && data.modelId && data.modelId !== model)
            upstreamModel = data.modelId;
          if (typeof data.content === "string" && data.content) {
            outputEnded = false;
            endThinking();
            outputStarted = true;
            attemptText += data.content;
            onText(data.content);
          }
        } else if (event === "reasoningContentEvent") {
          const { text, signature, redactedContent } = data;
          if ([text, signature, redactedContent].some((value) => value != null && typeof value !== "string"))
            throw new KiroHttpError("Invalid Kiro reasoning event.");
          if (text) {
            outputEnded = false;
            // A signature seals its phase; later text is a new phase, never re-signed.
            if (thinking && Object.hasOwn(thinking, "thinkingSignature")) endThinking();
            if (!thinking) {
              thinking = { type: "thinking", thinking: "" };
              reasoningBlocks.push(thinking);
              outputStarted = true;
              onReasoning({ type: "start", block: thinking });
            }
            thinking.thinking += text;
            onReasoning({ type: "delta", block: thinking, delta: text });
          }
          // Native signatures are complete values: replace, never concatenate or display.
          if (signature && thinking) thinking.thinkingSignature = signature;
          if (redactedContent) {
            outputEnded = false;
            endThinking();
            const block = { type: "redactedThinking", data: redactedContent };
            reasoningBlocks.push(block);
            outputStarted = true;
            onReasoning({ type: "redacted", block });
          }
        } else if (event === "toolUseEvent") {
          outputStarted = true;
          outputEnded = false;
          endThinking();
          // Incomplete tool calls never reach the host.
          const id = data.toolUseId;
          if (typeof id !== "string" || !id)
            throw new KiroHttpError("Kiro tool event omitted its toolUseId.");
          let call = calls.get(id);
          if (!call) {
            call = { id, name: data.name, input: "", stopped: false };
            calls.set(id, call);
          }
          if (call.stopped)
            throw new KiroHttpError("Kiro sent tool arguments after the tool completed.");
          if (data.name) {
            if (call.name && call.name !== data.name)
              throw new KiroHttpError("Kiro changed a tool name during streaming.");
            call.name = data.name;
          }
          if (typeof data.input === "string") {
            if (!call.snapshot) call.input += data.input;
          } else if (data.input && typeof data.input === "object" && !Array.isArray(data.input)) {
            call.snapshot = data.input;
            call.input = "";
          } else if (data.input !== undefined) {
            throw new KiroHttpError("Invalid Kiro tool argument fragment.");
          }
          if (data.stop === true) {
            if (typeof call.name !== "string" || !call.name)
              throw new KiroHttpError("Kiro returned an incomplete tool call.");
            try {
              call.arguments = call.snapshot ?? JSON.parse(call.input.trim() || "{}");
            } catch {
              throw new KiroHttpError("Kiro returned invalid JSON tool arguments.");
            }
            if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments))
              throw new KiroHttpError("Kiro tool arguments must be a JSON object.");
            call.stopped = true;
            stoppedCalls++;
          }
        } else if (event === "contextUsageEvent") {
          const percentage = data.contextUsagePercentage;
          if (Number.isFinite(contextWindow) && contextWindow > 0 &&
            Number.isFinite(percentage) && percentage >= 0 && percentage <= 100) {
            contextTokens = Math.round((percentage / 100) * contextWindow);
          }
        } else if (event === "meteringEvent") {
          if (Number.isFinite(data.usage) && data.usage >= 0 &&
            typeof data.unit === "string" && /^credits?$/i.test(data.unit))
            credits = (credits ?? 0) + data.usage;
        } else if (event === "toolResultEvent") {
          throw new KiroHttpError("Kiro returned a server-side tool result; only actual OMP-executed tool results are supported.", {
            code: "UnsupportedServerToolResult",
          });
        } else if (event === "invalidStateEvent") {
          if (isOverflowRejection(data.code, data.reason, JSON.stringify(data)))
            throw contextOverflow(undefined, { code: "InvalidState" });
          throw new KiroHttpError(
            `Kiro invalid state: ${safeMessage(data.reason ?? data.message, auth)}`,
            { code: "InvalidState" },
          );
        }
        if (reason) {
          if (stopReason !== "length") stopReason = reason;
          outputEnded = true;
        }
      }
      signal?.throwIfAborted();
      if (refusal) throw refusal;
      return finish();
      } catch (cause) {
        const error = refusal ?? (metered && !(cause instanceof Error)
          ? new KiroHttpError("Kiro did not finish the billed response.") : cause);
        // Only a transport cut after an explicit, validated stop can count as
        // complete. A paid but unfinished attempt may not release buffered tools.
        if (metered && outputEnded && !signal?.aborted &&
          (isTransientNetworkError(error) || error?.message === "Truncated AWS event stream") &&
          (stopReason === "toolUse" ? calls.size > 0 && stoppedCalls === calls.size :
            (!calls.size || stopReason === "length") && /\S/.test(attemptText))) {
          return finish();
        }
        if (error instanceof Error && !signal?.aborted) {
          if (metered) error.metered = true;
          const usage = finalUsage(tokens, contextTokens, credits);
          if (usage) error.usage = usage;
          if (responseId) error.responseId = safeMessage(responseId, auth);
          if (upstreamModel) error.upstreamModel = upstreamModel;
        }
        // Failed-attempt reasoning stays display-only: no signature or opaque replay.
        for (const block of reasoningBlocks) {
          if (block.type === "thinking") delete block.thinkingSignature;
          else block.data = "";
        }
        try {
          endThinking();
        } catch {
          /* The attempt's own failure remains the reported error. */
        }
        throw error;
      } finally {
        request.close();
        if (dispatched && onAttempt) {
          // Retain only reported counters: absent fields are not zeroes. Never
          // put request bodies, upstream error text or credentials in the log.
          onAttempt({
            provider: route ?? provider,
            status: completed ? "done" : signal?.aborted ? "aborted" : "error",
            httpStatus, outputStarted, metered, credits, ...tokens,
          });
        }
      }
    }, {
      signal,
      retry: { ...policy, maxAttempts },
      shouldRetry(error) {
        if (metered) return false;
        if (outputStarted && !(continuePartial && attemptText.trim()) && typeof onRestart !== "function") return false;
        return isTransientHttpError(error);
      },
      async onRetry(info) {
        if (attemptText && continuePartial) {
          continueHttpRequest(prepared, attemptText);
          requestBody = JSON.stringify(body);
        } else if (onRestart) await onRestart(info);
        if (onRetry) await onRetry(info);
        signal?.throwIfAborted();
        attemptText = "";
        outputStarted = false;
      },
    });
  };
}

export const runHttpTurn = createHttpTransport();

export async function discoverHttpModels({
  signal,
  fetchImpl = defaultFetch,
  authProvider = loadKiroServiceAuth,
  retry,
} = {}) {
  let auth = await authProvider({ signal, fetchImpl, retry });
  const models = new Map();
  const seenTokens = new Set();
  let nextToken;
  do {
    signal?.throwIfAborted();
    const input = {
      origin: "KIRO_CLI",
      ...(auth.kind !== "api-key" && auth.profile_arn ? { profileArn: auth.profile_arn } : {}),
      ...(nextToken ? { nextToken } : {}),
    };
    const url = new URL(endpointFor(auth, "management"));
    const data = await fetchWithRetry(fetchImpl, url, {
      method: "POST",
      redirect: "error",
      signal,
      body: JSON.stringify(input),
    }, {
      retry,
      async prepareRequest(init) {
        auth = await refreshExpiredKiroAuth(auth, { signal, fetchImpl, retry, authProvider });
        return { ...init, headers: kiroCliServiceHeaders("ListAvailableModels", auth.access_token) };
      },
      async consume(response) {
        if (!response.ok) {
          await response.body?.cancel();
          throw new KiroHttpError(`Kiro model catalog failed (HTTP ${response.status}).`, {
            status: response.status,
          });
        }
        return response.json();
      },
    });
    if (!Array.isArray(data.models))
      throw new KiroHttpError("Kiro model catalog returned no models array.");
    for (const model of data.models) {
      if (typeof model?.modelId !== "string" || !model.modelId.trim() || /[\p{Cc}\p{Cf}]/u.test(model.modelId))
        throw new KiroHttpError("Kiro model catalog returned an invalid model ID.");
      if (models.has(model.modelId)) continue;
      const inputLimit = model.tokenLimits?.maxInputTokens;
      const outputLimit = model.tokenLimits?.maxOutputTokens;
      const maxTokens = Number.isSafeInteger(outputLimit) && outputLimit > 0 ? outputLimit : undefined;
      const schema = model.additionalModelRequestFieldsSchema;
      kiroThinkingConfig(schema);
      kiroOutputLimit(schema, maxTokens);
      models.set(model.modelId, {
        id: model.modelId,
        name: typeof model.modelName === "string" && model.modelName.trim() && !/[\p{Cc}\p{Cf}]/u.test(model.modelName)
          ? model.modelName : model.modelId,
        ...(Number.isSafeInteger(inputLimit) && inputLimit > 0 ? { contextWindow: inputLimit } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(model.rateUnit === "Credit" && Number.isFinite(model.rateMultiplier) && model.rateMultiplier >= 0
          ? { premiumMultiplier: model.rateMultiplier } : {}),
        ...(Array.isArray(model.supportedInputTypes) ? {
          supportedInputTypes: model.supportedInputTypes.filter((type) => typeof type === "string" && type.trim()),
        } : {}),
        ...(schema == null ? {} : { additionalModelRequestFieldsSchema: schema }),
      });
    }
    nextToken = data.nextToken;
    if (nextToken) {
      if (typeof nextToken !== "string" || seenTokens.has(nextToken))
        throw new KiroHttpError("Kiro model catalog returned an invalid pagination token.");
      seenTokens.add(nextToken);
    }
  } while (nextToken);
  return [...models.values()];
}
