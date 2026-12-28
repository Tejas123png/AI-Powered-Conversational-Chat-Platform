import { describe, it } from "node:test";
import assert from "node:assert/strict";
import getAIresponse, {
  AIProviderError,
  formatConversationContents,
  logAIEvent,
  parseAIResponse,
  validateAIConfig,
} from "../backend/utils/OpenAIresponse.js";

const createSilentLogger = () => {
  const logs = [];
  return {
    logs,
    info: (line) => logs.push(line),
    error: (line) => logs.push(line),
    warn: (line) => logs.push(line),
  };
};

describe("AI Provider Configuration Validation", () => {
  it("fails when GEMINI_API_KEY is missing or blank", () => {
    assert.equal(validateAIConfig({}).valid, false);
    assert.equal(validateAIConfig({ GEMINI_API_KEY: "   " }).valid, false);
  });

  it("fails when AI_TIMEOUT_MS is invalid", () => {
    const res = validateAIConfig({ GEMINI_API_KEY: "test-key", AI_TIMEOUT_MS: "-10" });
    assert.equal(res.valid, false);
    assert.match(res.error, /AI_TIMEOUT_MS/);
  });

  it("passes with valid key and timeout without returning the secret", () => {
    const res = validateAIConfig({ GEMINI_API_KEY: "super-secret-value", AI_TIMEOUT_MS: "15000" });
    assert.equal(res.valid, true);
    assert.equal(res.timeoutMs, 15000);
    assert.ok(!JSON.stringify(res).includes("super-secret-value"));
  });
});

describe("Prompt Construction & Conversation History", () => {
  it("returns trimmed prompt string when no history is present", () => {
    assert.equal(formatConversationContents([], "  Hello AI  "), "Hello AI");
  });

  it("rejects empty or non-string prompts", () => {
    assert.throws(
      () => formatConversationContents([], "   "),
      (err) => err instanceof AIProviderError && err.code === "INVALID_PROMPT"
    );
    assert.throws(
      () => formatConversationContents([], null),
      (err) => err instanceof AIProviderError && err.status === 400
    );
  });

  it("formats multi-turn history using Gemini role names", () => {
    const contents = formatConversationContents(
      [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello!" },
      ],
      "How are you?"
    );
    assert.deepEqual(contents, [
      { role: "user", parts: [{ text: "Hi" }] },
      { role: "model", parts: [{ text: "Hello!" }] },
      { role: "user", parts: [{ text: "How are you?" }] },
    ]);
  });

  it("truncates history to the most recent 20 messages", () => {
    const history = Array.from({ length: 25 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg-${i}`,
    }));
    const contents = formatConversationContents(history, "latest");
    assert.equal(contents.length, 21);
    assert.equal(contents[0].parts[0].text, "msg-5");
    assert.equal(contents[20].parts[0].text, "latest");
  });

  it("rejects malformed history entries", () => {
    assert.throws(
      () => formatConversationContents([{ role: "system", content: "bad" }], "hi"),
      (err) => err instanceof AIProviderError && err.code === "INVALID_HISTORY"
    );
  });
});

describe("Response Parsing", () => {
  it("returns trimmed response text for valid model output", () => {
    assert.equal(parseAIResponse({ text: "  Hello world  " }), "Hello world");
  });

  it("rejects empty, null, or malformed responses", () => {
    for (const bad of [null, undefined, {}, { text: "" }, { text: "   " }, { text: 123 }]) {
      assert.throws(
        () => parseAIResponse(bad),
        (err) => err instanceof AIProviderError && err.code === "EMPTY_RESPONSE"
      );
    }
  });
});

describe("getAIresponse (Mocked LLM Integration)", () => {
  it("returns parsed response and logs latency without exposing prompts or secrets", async () => {
    const logger = createSilentLogger();
    const secretPrompt = "SENSITIVE_PROMPT_TOKEN_XYZ";
    const secretReply = "SENSITIVE_REPLY_TOKEN_ABC";
    const client = {
      models: {
        generateContent: async () => ({ text: secretReply }),
      },
    };

    const result = await getAIresponse(secretPrompt, {
      client,
      models: ["mock-model"],
      logger,
    });

    assert.equal(result, secretReply);
    assert.equal(logger.logs.length, 1);
    const parsed = JSON.parse(logger.logs[0]);
    assert.equal(parsed.status, "ok");
    assert.equal(parsed.model, "mock-model");
    assert.equal(typeof parsed.durationMs, "number");
    assert.ok(!logger.logs[0].includes(secretPrompt));
    assert.ok(!logger.logs[0].includes(secretReply));
  });

  it("falls back to next model when primary model returns 404", async () => {
    const calledModels = [];
    const logger = createSilentLogger();
    const client = {
      models: {
        generateContent: async ({ model }) => {
          calledModels.push(model);
          if (model === "model-a") {
            const err = new Error("Model not found");
            err.status = 404;
            throw err;
          }
          return { text: "fallback success" };
        },
      },
    };

    const result = await getAIresponse("hello", {
      client,
      models: ["model-a", "model-b"],
      logger,
    });

    assert.equal(result, "fallback success");
    assert.deepEqual(calledModels, ["model-a", "model-b"]);
  });

  it("retries on rate-limit (429) and succeeds on subsequent attempt", async () => {
    let calls = 0;
    const logger = createSilentLogger();
    const client = {
      models: {
        generateContent: async () => {
          calls++;
          if (calls === 1) {
            const err = new Error("Rate limit exceeded");
            err.status = 429;
            throw err;
          }
          return { text: "recovered" };
        },
      },
    };

    const result = await getAIresponse("hello", {
      client,
      models: ["mock-model"],
      maxRetries: 2,
      retryDelayMs: 5,
      logger,
    });

    assert.equal(result, "recovered");
    assert.equal(calls, 2);
  });

  it("throws RATE_LIMITED (429) after exhausting retries", async () => {
    const logger = createSilentLogger();
    const client = {
      models: {
        generateContent: async () => {
          const err = new Error("Resource exhausted");
          err.status = 429;
          throw err;
        },
      },
    };

    await assert.rejects(
      () =>
        getAIresponse("hello", {
          client,
          models: ["mock-model"],
          maxRetries: 1,
          retryDelayMs: 5,
          logger,
        }),
      (err) => err instanceof AIProviderError && err.code === "RATE_LIMITED" && err.status === 429
    );
  });

  it("throws AI_TIMEOUT (504) when provider exceeds timeout", async () => {
    const logger = createSilentLogger();
    const client = {
      models: {
        generateContent: () =>
          new Promise((resolve) => setTimeout(() => resolve({ text: "late" }), 200)),
      },
    };

    await assert.rejects(
      () =>
        getAIresponse("hello", {
          client,
          models: ["mock-model"],
          timeoutMs: 25,
          maxRetries: 0,
          logger,
        }),
      (err) => err instanceof AIProviderError && err.code === "AI_TIMEOUT" && err.status === 504
    );
  });

  it("maps generic provider errors to PROVIDER_ERROR (502)", async () => {
    const logger = createSilentLogger();
    const client = {
      models: {
        generateContent: async () => {
          throw new Error("Upstream failure with key=SECRET123");
        },
      },
    };

    await assert.rejects(
      () =>
        getAIresponse("hello", {
          client,
          models: ["mock-model"],
          maxRetries: 0,
          logger,
        }),
      (err) =>
        err instanceof AIProviderError &&
        err.code === "PROVIDER_ERROR" &&
        err.status === 502 &&
        !err.message.includes("SECRET123")
    );
  });

  it("logAIEvent outputs structured JSON with expected fields", () => {
    const logger = createSilentLogger();
    logAIEvent({ event: "test", model: "m1", durationMs: 42, status: "ok", attempt: 1 }, logger);
    const parsed = JSON.parse(logger.logs[0]);
    assert.equal(parsed.component, "llm");
    assert.equal(parsed.durationMs, 42);
    assert.ok(parsed.timestamp);
  });
});
