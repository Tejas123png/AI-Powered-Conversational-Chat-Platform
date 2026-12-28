import { describe, it } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import User from "../backend/models/user.js";
import Thread from "../backend/models/thread.js";

describe("Mongoose Schema Validation (Offline)", () => {
  it("User model requires name, email, and min-length password", async () => {
    const invalidUser = new User({ email: "invalid@example.com", password: "123" });
    await assert.rejects(
      () => invalidUser.validate(),
      (err) => Boolean(err?.errors?.name && err?.errors?.password)
    );
  });

  it("Thread model validates message role enum and required userId", async () => {
    const invalidThread = new Thread({
      thread_id: "t-1",
      messages: [{ role: "invalid-role", content: "hi" }],
    });
    await assert.rejects(
      () => invalidThread.validate(),
      (err) => Boolean(err?.errors?.userId && err?.errors?.["messages.0.role"])
    );
  });
});

describe("Database Connectivity", () => {
  const testUri = process.env.TEST_MONGO_URI;

  it(
    "connects and pings MongoDB when TEST_MONGO_URI is configured",
    { skip: !testUri ? "TEST_MONGO_URI not set (set in CI service container to enable)" : false },
    async () => {
      await mongoose.connect(testUri, { serverSelectionTimeoutMS: 5000 });
      try {
        assert.equal(mongoose.connection.readyState, 1);
        const ping = await mongoose.connection.db.admin().ping();
        assert.equal(ping.ok, 1);
      } finally {
        await mongoose.connection.close();
      }
    }
  );
});
