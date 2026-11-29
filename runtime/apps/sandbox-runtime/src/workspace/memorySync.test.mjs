// Memory callbacks carry the shared workspace they came from, so copilot-v2 can
// share the memory to that scope. Only `group:` used to be forwarded: an org or
// project write reached the app with no owner and became a private row.
import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../config.mjs";
import { isSharedMemoryOwner, notifyMemoryChange } from "./memorySync.mjs";

const P = "5d1c1c47-6c3c-4bd5-9a43-2f0a7f1b9c11";

async function payloadFor(owner) {
  const sent = [];
  const realFetch = globalThis.fetch;
  const prev = config.memorySync;
  config.memorySync = { url: "http://app.invalid/api/agent-next/memory/callback", token: "t" };
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
  try {
    notifyMemoryChange("u1", ".unieai/agent/memories/note.md", "upsert", "hello", owner);
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    globalThis.fetch = realFetch;
    config.memorySync = prev;
  }
  assert.equal(sent.length, 1);
  return sent[0];
}

test("org, group and project owners are forwarded with the memory", async () => {
  for (const owner of [`org:${P}`, `group:${P}`, `project:${P}`]) {
    const body = await payloadFor(owner);
    assert.equal(body.owner, owner, owner);
    assert.equal(body.path, "note.md");
  }
});

test("personal writes carry no owner", async () => {
  assert.equal((await payloadFor(`user:${P}`)).owner, undefined);
  assert.equal((await payloadFor(undefined)).owner, undefined);
  assert.equal(isSharedMemoryOwner("project:"), false);
});
