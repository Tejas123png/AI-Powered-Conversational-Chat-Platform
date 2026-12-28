import { GoogleGenAI } from "@google/genai";
import "dotenv/config";

// Models in priority order - confirmed available on this API key
export const MODELS = [
  "gemini-3.5-flash",
  "gemini-3.6-flash",
  "gemini-2.5-flash",
  "gemini-flash-latest",
];

const DEFAULT_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 30_000;
const DEFAULT_MAX_RETRIES = Number(process.env.AI_MAX_RETRIES) || 1;
const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_HISTORY_MESSAGES = 20;

export class AIProviderError extends Error {
  constructor(message, { code = "AI_ERROR", status = 500, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "AIProviderError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Validate LLM provider configuration without exposing secret values.
 */
export const validateAIConfig = (env = process.env) => {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return {
      valid: false,
      error: "GEMINI_API_KEY is missing or empty",
    };
  }
  const timeoutMs = env.AI_TIMEOUT_MS ? Number(env.AI_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return {
      valid: false,
      error: "AI_TIMEOUT_MS must be a positive number",
    };
  }
  return {
    valid: true,
    models: [...MODELS],
    timeoutMs,
  };
};

/**
 * Emit structured JSON observability events without logging API keys, prompts, or responses.
 */
export const logAIEvent = (event, logger = console) => {
  const payload = {
    timestamp: new Date().toISOString(),
    component: "llm",
    event: event.event,
    model: event.model || "unknown",
    durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
    status: event.status,
    errorCode: event.errorCode,
    attempt: event.attempt,
  };
  const line = JSON.stringify(payload);
  if (event.status === "error") {
    logger.error(line);
  } else {
    logger.info(line);
  }
};

/**
 * Build Gemini `contents` payload from optional conversation history + current user message.
 */
export const formatConversationContents = (history, currentMessage) => {
  if (typeof currentMessage !== "string" || !currentMessage.trim()) {
    throw new AIProviderError("Prompt message must be a non-empty string", {
      code: "INVALID_PROMPT",
      status: 400,
    });
  }

  const trimmedMessage = currentMessage.trim();

  if (!Array.isArray(history) || history.length === 0) {
    return trimmedMessage;
  }

  const recentHistory = history.slice(-MAX_HISTORY_MESSAGES);
  const contents = [];

  for (const entry of recentHistory) {
    if (
      !entry ||
      (entry.role !== "user" && entry.role !== "assistant") ||
      typeof entry.content !== "string" ||
      !entry.content.trim()
    ) {
      throw new AIProviderError("Invalid conversation history entry", {
        code: "INVALID_HISTORY",
        status: 400,
      });
    }
    contents.push({
      role: entry.role === "assistant" ? "model" : "user",
      parts: [{ text: entry.content.trim() }],
    });
  }

  contents.push({
    role: "user",
    parts: [{ text: trimmedMessage }],
  });

  return contents;
};

/**
 * Extract and validate text from a Gemini response object.
 */
export const parseAIResponse = (response) => {
  const text = response?.text;
  if (typeof text !== "string" || !text.trim()) {
    throw new AIProviderError("Received empty or malformed response from AI provider", {
      code: "EMPTY_RESPONSE",
      status: 502,
    });
  }
  return text.trim();
};

const isModelUnavailableError = (err) => {
  const msg = err?.message?.toLowerCase() || "";
  return err?.status === 404 || msg.includes("not found") || msg.includes("no longer available");
};

const isRateLimitError = (err) => {
  const msg = err?.message?.toLowerCase() || "";
  return (
    err?.status === 429 ||
    msg.includes("rate limit") ||
    msg.includes("resource exhausted") ||
    msg.includes("quota")
  );
};

const isTransientError = (err) =>
  isRateLimitError(err) || err?.status === 503 || err?.status === 502;

const withTimeout = (promise, timeoutMs) => {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new AIProviderError(`AI provider request timed out after ${timeoutMs}ms`, {
          code: "AI_TIMEOUT",
          status: 504,
        })
      );
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let cachedClient = null;
const getDefaultClient = () => {
  if (!cachedClient) {
    const config = validateAIConfig();
    if (!config.valid) {
      throw new AIProviderError(config.error, {
        code: "INVALID_CONFIG",
        status: 503,
      });
    }
    cachedClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return cachedClient;
};

/**
 * Request an AI completion with validation, timeout, retries, fallback models, and safe logging.
 */
const getAIresponse = async (message, options = {}) => {
  const {
    history = [],
    client = null,
    models = MODELS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    logger = console,
  } = options;

  const contents = formatConversationContents(history, message);
  const aiClient = client || getDefaultClient();

  let lastErr;
  for (const model of models) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const start = Date.now();
      try {
        const response = await withTimeout(
          aiClient.models.generateContent({ model, contents }),
          timeoutMs
        );
        const text = parseAIResponse(response);
        logAIEvent(
          {
            event: "generate_content",
            model,
            durationMs: Date.now() - start,
            status: "ok",
            attempt: attempt + 1,
          },
          logger
        );
        return text;
      } catch (err) {
        lastErr = err;
        const durationMs = Date.now() - start;

        if (err instanceof AIProviderError) {
          logAIEvent(
            {
              event: "generate_content",
              model,
              durationMs,
              status: "error",
              errorCode: err.code,
              attempt: attempt + 1,
            },
            logger
          );
          throw err;
        }

        if (isModelUnavailableError(err)) {
          logAIEvent(
            {
              event: "model_unavailable",
              model,
              durationMs,
              status: "error",
              errorCode: "MODEL_UNAVAILABLE",
              attempt: attempt + 1,
            },
            logger
          );
          break; // Try next fallback model
        }

        if (isTransientError(err) && attempt < maxRetries) {
          logAIEvent(
            {
              event: "retrying",
              model,
              durationMs,
              status: "error",
              errorCode: isRateLimitError(err) ? "RATE_LIMITED" : "PROVIDER_TRANSIENT",
              attempt: attempt + 1,
            },
            logger
          );
          await sleep(retryDelayMs * (attempt + 1));
          continue;
        }

        const mappedError = isRateLimitError(err)
          ? new AIProviderError("AI provider rate limit exceeded", {
              code: "RATE_LIMITED",
              status: 429,
              cause: err,
            })
          : new AIProviderError("AI provider request failed", {
              code: "PROVIDER_ERROR",
              status: 502,
              cause: err,
            });

        logAIEvent(
          {
            event: "generate_content",
            model,
            durationMs,
            status: "error",
            errorCode: mappedError.code,
            attempt: attempt + 1,
          },
          logger
        );
        throw mappedError;
      }
    }
  }

  throw new AIProviderError("All configured AI models are unavailable", {
    code: "MODEL_UNAVAILABLE",
    status: 503,
    cause: lastErr,
  });
};

export default getAIresponse;
