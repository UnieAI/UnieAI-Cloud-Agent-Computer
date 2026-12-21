/**
 * 公司的沙盒上限（pool/org-caps.mjs ＋ manager.mjs 的那一段）。
 * roy 2026-10-29：「平台後台要能限制公司的沙盒使用量＝專案＋用戶量×2」。
 * 重點：只擋「要開新的一台」；接回同一個對話／同一個擁有者那一台永遠不擋。
 */
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";

import test from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
let ctr = 0;
cube.resetBackend();
cube.setBackend({
  createSandbox: async ({ userId, sessionId }) => ({ sandboxId: `org_${++ctr}`, workspaceId: `ws_${ctr}`, workspaceDir: `/tmp/o_${ctr}`, userId, sessionId }),
  destroySandbox: async () => undefined,
});
const { allocateSandbox, releaseSandbox, orgSandboxUsage } = await import("./manager.mjs");
const { setOrgCaps, resetOrgCapsForTests, orgCapVerdict, countByOrg, orgOfOwner } = await import("./org-caps.mjs");

const ORG = "11111111-1111-1111-1111-111111111111";
const caps = (max) => ({ orgs: { [ORG]: { max, owners: [`group:g1`, `project:p1`, `project:p2`] } } });
const alloc = (userId, sessionId, owner) => allocateSandbox({ userId, sessionId, workspaceMode: "user", workspaceOwner: owner });

test("setOrgCaps: whole payload valid or nothing changes", () => {
  resetOrgCapsForTests();
  assert.equal(setOrgCaps(caps(2)), true);
  assert.equal(orgOfOwner("project:p1"), ORG);
  assert.equal(orgOfOwner(`org:${ORG}`), ORG, "the org's own shared space always counts as the org's");
  assert.equal(orgOfOwner("user:u1"), null, "personal space belongs to no company");
  assert.equal(setOrgCaps({ orgs: { [ORG]: { max: -1, owners: [] } } }), false);
  assert.equal(setOrgCaps({ orgs: { [ORG]: { max: 3, owners: ["user:u1"] } } }), false, "a personal owner is not an org owner");
  assert.equal(setOrgCaps({ orgs: { [ORG]: { max: 1.5, owners: [] } } }), false);
  assert.equal(orgOfOwner("project:p2"), ORG, "a rejected push keeps the previous one");
});

test("countByOrg ignores machine-bound sandboxes and other owners", () => {
  setOrgCaps(caps(5));
  const counts = countByOrg([
    { workspaceOwner: "project:p1" },
    { workspaceOwner: "group:g1" },
    { workspaceOwner: "project:p2", machineKind: "local" },
    { workspaceOwner: "user:u1" },
    { workspaceOwner: "project:other" },
  ]);
  assert.equal(counts.get(ORG), 2);
  assert.deepEqual(orgCapVerdict("project:p1", [{ workspaceOwner: "group:g1" }]), { allow: true, orgId: ORG, active: 1, limit: 5 });
  assert.deepEqual(orgCapVerdict("user:u1", []), { allow: true, orgId: null, active: 0, limit: null });
});

test("not pushed → no company limit at all (deploying changes nothing)", async () => {
  resetOrgCapsForTests();
  const a = await alloc("u-np1", "s-np1", "project:p1");
  const b = await alloc("u-np2", "s-np2", "project:p1");
  assert.equal(orgSandboxUsage().pushed, false);
  releaseSandbox(a.entry.sandboxId); releaseSandbox(b.entry.sandboxId);
});

test("a NEW sandbox over the cap is refused with org_sandbox_limit; reuse is never blocked", async () => {
  resetOrgCapsForTests();
  setOrgCaps(caps(2));
  const a = await alloc("u-a", "s-a", "project:p1");
  const b = await alloc("u-b", "s-b", "group:g1");
  assert.equal(orgSandboxUsage().orgs[ORG].active, 2);

  // Same session → the same sandbox, even though the org is at its cap.
  const again = await alloc("u-a", "s-a", "project:p1");
  assert.equal(again.reconnect, true);
  assert.equal(again.entry.sandboxId, a.entry.sandboxId);
  // Same user + owner, new session → owner-slot reuse, also allowed.
  const tab2 = await alloc("u-b", "s-b2", "group:g1");
  assert.equal(tab2.reconnect, true);
  assert.equal(tab2.entry.sandboxId, b.entry.sandboxId);

  // A third member opening a new one → refused.
  await assert.rejects(alloc("u-c", "s-c", "project:p2"), (err) => {
    assert.equal(err.code, "org_sandbox_limit");
    assert.equal(err.status, 429);
    assert.equal(err.details.limit, 2);
    assert.equal(err.details.active, 2);
    assert.equal(err.details.org_id, ORG);
    return true;
  });
  // Their personal space is not the company's → allowed.
  const personal = await alloc("u-c", "s-c-personal", "user:u-c");
  assert.equal(personal.reconnect, false);

  // One frees up → the third member gets in.
  releaseSandbox(a.entry.sandboxId);
  const c = await alloc("u-c", "s-c", "project:p2");
  assert.equal(c.reconnect, false);
  for (const x of [b, c, personal]) releaseSandbox(x.entry.sandboxId);
});

test("cap 0 (an org with nobody in it) really means no new sandboxes, not unlimited", async () => {
  resetOrgCapsForTests();
  setOrgCaps(caps(0));
  await assert.rejects(alloc("u-z", "s-z", "project:p1"), (err) => err.code === "org_sandbox_limit");
  resetOrgCapsForTests();
});
