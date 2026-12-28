import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import app from "../app.js";
import User from "../backend/models/user.js";
import Thread from "../backend/models/thread.js";
import { AIProviderError } from "../backend/utils/OpenAIresponse.js";

const TEST_SECRET = "ci-integration-test-jwt-secret-not-for-prod";
const TEST_USER = {
  _id: "507f1f77bcf86cd799439011",
  name: "Test User",
  email: "test@example.com",
};

let server;
let baseUrl;
let authCookie;

// Store originals to restore after tests
const origFindById = User.findById;
const origThreadFindOne = Thread.findOne;
const origThreadFind = Thread.find;

before(async () => {
  process.env.JWT_SECRET = TEST_SECRET;
  const token = jwt.sign({ id: TEST_USER._id }, TEST_SECRET, { expiresIn: "1h" });
  authCookie = `token=${token}`;

  User.findById = () => ({
    select: async () => TEST_USER,
  });

  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  User.findById = origFindById;
  Thread.findOne = origThreadFindOne;
  Thread.find = origThreadFind;
  delete app.locals.getAIresponse;
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

describe("Health & Readiness Endpoints", () => {
  it("GET /health returns 200 with uptime and database state", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(typeof body.uptime, "number");
    assert.equal(body.database.state, "disconnected");
    assert.equal(body.database.connected, false);
  });

  it("GET /ready returns 503 when MongoDB is disconnected", async () => {
    const res = await fetch(`${baseUrl}/ready`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.status, "not_ready");
  });
});

describe("Authentication & Authorization", () => {
  it("POST /api/auth/register validates missing fields", async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "a@b.com" }),
    });
    assert.equal(res.status, 400);
  });

  it("POST /api/auth/login validates missing fields", async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
  });

  it("GET /api/auth/me returns 401 without cookie", async () => {
    const res = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(res.status, 401);
  });

  it("GET /api/thread returns 401 without auth cookie", async () => {
    const res = await fetch(`${baseUrl}/api/thread`);
    assert.equal(res.status, 401);
  });

  it("POST /api/auth/logout clears cookie and returns 200", async () => {
    const res = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST" });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("set-cookie") || "";
    assert.match(setCookie, /token=;/);
  });
});

describe("Conversational API Endpoints (Mocked DB & LLM)", () => {
  it("POST /api/chat returns 400 on missing or whitespace-only message", async () => {
    const res1 = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: authCookie },
      body: JSON.stringify({ thread_id: "t-1" }),
    });
    assert.equal(res1.status, 400);

    const res2 = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: authCookie },
      body: JSON.stringify({ thread_id: "t-1", message: "   " }),
    });
    assert.equal(res2.status, 400);
  });

  it("POST /api/chat returns mocked assistant response and saves history", async () => {
    let savedDoc = null;
    const mockThread = {
      _id: "607f1f77bcf86cd799439022",
      userId: TEST_USER._id,
      thread_id: "thread-abc",
      title: "New Chat",
      messages: [{ role: "user", content: "First question" }],
      save: async function () {
        savedDoc = this;
        return this;
      },
    };
    Thread.findOne = async () => mockThread;

    let receivedHistory = null;
    app.locals.getAIresponse = async (msg, opts) => {
      receivedHistory = opts.history;
      return `Mocked reply to: ${msg}`;
    };

    const res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: authCookie },
      body: JSON.stringify({ thread_id: "thread-abc", message: "Follow-up" }),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.thread_id, "thread-abc");
    assert.equal(body.assistantMessage.content, "Mocked reply to: Follow-up");
    assert.deepEqual(receivedHistory, [{ role: "user", content: "First question" }]);
    assert.ok(savedDoc);
    assert.equal(savedDoc.messages.length, 3);
  });

  it("POST /api/chat maps AI timeout to HTTP 504", async () => {
    Thread.findOne = async () => ({
      _id: "607f1f77bcf86cd799439023",
      userId: TEST_USER._id,
      thread_id: "thread-timeout",
      title: "Timeout",
      messages: [],
      save: async function () {
        return this;
      },
    });
    app.locals.getAIresponse = async () => {
      throw new AIProviderError("AI provider request timed out", {
        code: "AI_TIMEOUT",
        status: 504,
      });
    };

    const res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: authCookie },
      body: JSON.stringify({ thread_id: "thread-timeout", message: "Hello" }),
    });
    assert.equal(res.status, 504);
  });

  it("POST /api/chat maps AI rate limit to HTTP 429", async () => {
    Thread.findOne = async () => ({
      _id: "607f1f77bcf86cd799439024",
      userId: TEST_USER._id,
      thread_id: "thread-429",
      title: "Limit",
      messages: [],
      save: async function () {
        return this;
      },
    });
    app.locals.getAIresponse = async () => {
      throw new AIProviderError("AI provider rate limit exceeded", {
        code: "RATE_LIMITED",
        status: 429,
      });
    };

    const res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: authCookie },
      body: JSON.stringify({ thread_id: "thread-429", message: "Hello" }),
    });
    assert.equal(res.status, 429);
  });

  it("GET /api/thread returns user threads when authenticated", async () => {
    Thread.find = () => ({
      sort: async () => [{ _id: "1", thread_id: "t-1", title: "Saved Chat", messages: [] }],
    });

    const res = await fetch(`${baseUrl}/api/thread`, {
      headers: { Cookie: authCookie },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.length, 1);
    assert.equal(body[0].title, "Saved Chat");
  });

  it("CORS allows localhost origin and blocks unknown origins", async () => {
    const allowed = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "http://localhost:5173" },
    });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:5173");

    const blocked = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "https://evil.example.com" },
    });
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
  });
});
