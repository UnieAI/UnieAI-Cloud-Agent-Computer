import { test } from "node:test";
import assert from "node:assert/strict";

import { SandboxError } from "./error.mjs";
import {
  ALWAYS_DENIED_CIDRS, createEgressGate, nameMatches, normalizeEgressPolicy, parseCidr, parseDenyCidrs, parseIPv4, wrapNetBackend,
} from "./egress-policy.mjs";

test("parseIPv4 accepts only canonical dotted quads", () => {
  assert.equal(parseIPv4("1.2.3.4"), 0x01020304);
  assert.equal(parseIPv4("255.255.255.255"), 0xffffffff);
  for (const bad of ["127.1", "0x7f.0.0.1", "010.0.0.1", "2130706433", "1.2.3.256", "1.2.3.4.5", "::1", "", " 1.2.3.4", "1.2.3.-1"]) {
    assert.equal(parseIPv4(bad), null, bad);
  }
});

test("parseCidr / parseDenyCidrs refuse malformed entries", () => {
  assert.deepEqual(parseCidr("10.1.2.3/8"), { base: 0x0a000000, mask: 0xff000000, text: "10.1.2.3/8" });
  for (const bad of ["10.0.0.0", "10.0.0.0/33", "10.0.0/8", "fe80::/10", "a.b.c.d/8"]) {
    assert.throws(() => parseCidr(bad), /not an IPv4 CIDR/, bad);
  }
  assert.throws(() => parseDenyCidrs(["8.8.8.0/24", "nope"]), /not an IPv4 CIDR/);
});

test("normalizeEgressPolicy: closed by default, unrecognised values refused (never read as allow)", () => {
  assert.equal(normalizeEgressPolicy(undefined).kind, "none");
  assert.equal(normalizeEgressPolicy(null).kind, "none");
  assert.equal(normalizeEgressPolicy("").kind, "none");
  assert.equal(normalizeEgressPolicy("EGRESS_DENY").kind, "none");
  assert.equal(normalizeEgressPolicy("egress_allow").kind, "open");
  const al = normalizeEgressPolicy({ default: "deny", allow: ["PyPI.org.", "*.pythonhosted.org", "pypi.org"] });
  assert.deepEqual({ kind: al.kind, patterns: [...al.patterns] }, { kind: "allowlist", patterns: ["pypi.org", "*.pythonhosted.org"] });
  assert.equal(normalizeEgressPolicy({ default: "deny", allow: [] }).kind, "none");
  const refused = [
    "allow", "egress_allow_all", 1, true, [],
    { default: "allow", allow: ["x.org"] },
    { default: "deny" },
    { default: "deny", allow: ["8.8.8.8"] },          // an IP literal is not a name
    { default: "deny", allow: ["*.org.."] },
    { default: "deny", allow: ["exa mple.org"] },
    { default: "deny", allow: ["x.org"], extra: 1 },
    { default: "deny", allow: Array.from({ length: 65 }, (_, i) => `h${i}.example.org`) },
  ];
  for (const v of refused) {
    assert.throws(() => normalizeEgressPolicy(v), (e) => e instanceof SandboxError && e.status === 400, JSON.stringify(v));
  }
});

test("nameMatches: a wildcard covers subdomains, not the bare name", () => {
  assert.ok(nameMatches("*.pythonhosted.org", "files.pythonhosted.org"));
  assert.ok(nameMatches("*.pythonhosted.org", "a.b.pythonhosted.org"));
  assert.ok(!nameMatches("*.pythonhosted.org", "pythonhosted.org"));
  assert.ok(!nameMatches("*.pythonhosted.org", "evilpythonhosted.org"));
  assert.ok(nameMatches("pypi.org", "PYPI.org."));
  assert.ok(!nameMatches("pypi.org", "pypi.org.evil.com"));
});

// The matrix: every always-denied range, under every policy, refused at connect.
const ALWAYS_DENIED_SAMPLES = [
  ["0.1.2.3", "0.0.0.0/8"], ["10.0.0.1", "RFC1918"], ["10.255.255.255", "RFC1918"], ["100.64.0.1", "CGNAT"],
  ["100.127.255.254", "CGNAT"], ["127.0.0.1", "loopback"], ["127.255.0.9", "loopback"], ["169.254.169.254", "metadata"],
  ["169.254.0.1", "link-local"], ["172.16.0.1", "RFC1918"], ["172.31.255.255", "RFC1918"], ["192.168.1.1", "RFC1918"],
  ["192.0.0.8", "IETF"], ["192.0.2.1", "TEST-NET-1"], ["198.18.0.1", "benchmarking"], ["198.19.255.1", "benchmarking"],
  ["198.51.100.7", "TEST-NET-2"], ["203.0.113.9", "TEST-NET-3"], ["224.0.0.251", "multicast"], ["239.1.1.1", "multicast"],
  ["240.0.0.1", "reserved"], ["255.255.255.255", "broadcast"],
];

test("connect matrix: private, loopback, link-local, CGNAT, multicast and reserved are refused under every policy", () => {
  const policies = [
    normalizeEgressPolicy(undefined),
    normalizeEgressPolicy("egress_allow"),
    normalizeEgressPolicy({ default: "deny", allow: ["internal.example.org"] }),
  ];
  for (const policy of policies) {
    const gate = createEgressGate({ policy });
    // An allowlisted name that answers with private addresses (rebinding): the
    // private answers are dropped at lookup AND refused at connect.
    assert.deepEqual(gate.recordLookup("internal.example.org", ALWAYS_DENIED_SAMPLES.map(([ip]) => ip)), []);
    for (const [ip, label] of ALWAYS_DENIED_SAMPLES) {
      const d = gate.checkConnect(ip);
      assert.equal(d.allow, false, `${policy.kind} ${ip} (${label})`);
      assert.equal(d.reason, "private_or_reserved", `${policy.kind} ${ip}`);
    }
  }
  // The samples really are inside the published list (the list is not empty by accident).
  assert.ok(ALWAYS_DENIED_CIDRS.length >= 15);
});

test("connect matrix: what each policy allows to a public address", () => {
  const pub = "93.184.216.34";
  const none = createEgressGate({ policy: normalizeEgressPolicy("egress_deny") });
  assert.deepEqual(none.checkConnect(pub), { allow: false, reason: "network_disabled" });
  assert.equal(none.networkEnabled, false);
  assert.equal(none.lookupAllowed("pypi.org"), false);

  const open = createEgressGate({ policy: normalizeEgressPolicy("egress_allow") });
  assert.equal(open.networkEnabled, true);
  assert.deepEqual(open.checkConnect(pub), { allow: true, reason: "egress_allow" });
  // Direct-IP connects need no lookup under egress_allow — public only.
  assert.equal(open.checkConnect("1.1.1.1").allow, true);

  const al = createEgressGate({ policy: normalizeEgressPolicy({ default: "deny", allow: ["pypi.org", "*.pythonhosted.org"] }) });
  // Precondition for the refusals below: the same address IS reachable once a
  // lookup of an allowed name returned it.
  assert.equal(al.checkConnect(pub).allow, false, "a direct-IP connect without a lookup");
  assert.equal(al.checkConnect(pub).reason, "not_resolved_from_allowed_name");
  assert.deepEqual(al.recordLookup("pypi.org", [pub, "10.0.0.5"]), [pub]);
  assert.deepEqual(al.checkConnect(pub), { allow: true, reason: "resolved_from_allowed_name" });
  // A name outside the list resolves to nothing and does not open its address.
  assert.equal(al.lookupAllowed("evil.example.com"), false);
  assert.deepEqual(al.recordLookup("evil.example.com", ["8.8.4.4"]), []);
  assert.equal(al.checkConnect("8.8.4.4").allow, false);
  // Non-IPv4 destinations are refused outright.
  assert.deepEqual(al.checkConnect("pypi.org"), { allow: false, reason: "not_an_ipv4_address" });
  assert.deepEqual(al.checkUdp(), { allow: false, reason: "udp_not_allowed" });
});

test("DNS rebinding: an allowed name that later answers a private address does not open it", () => {
  const gate = createEgressGate({ policy: normalizeEgressPolicy({ default: "deny", allow: ["rebind.example.org"] }) });
  assert.deepEqual(gate.recordLookup("rebind.example.org", ["93.184.216.34"]), ["93.184.216.34"]);
  assert.equal(gate.checkConnect("93.184.216.34").allow, true);
  assert.deepEqual(gate.recordLookup("rebind.example.org", ["127.0.0.1"]), []);
  assert.equal(gate.checkConnect("127.0.0.1").allow, false);
  // …and under egress_allow, where any public IP is fine, private stays refused.
  const open = createEgressGate({ policy: normalizeEgressPolicy("egress_allow") });
  assert.deepEqual(open.recordLookup("rebind.example.org", ["169.254.169.254", "1.1.1.1"]), ["1.1.1.1"]);
  assert.equal(open.checkConnect("169.254.169.254").allow, false);
});

test("the allowlist's resolved set is capped and expires", () => {
  let now = 1_000;
  const gate = createEgressGate({
    policy: normalizeEgressPolicy({ default: "deny", allow: ["*.example.org"] }),
    maxAllowedIps: 2, allowTtlMs: 100, now: () => now,
  });
  gate.recordLookup("a.example.org", ["1.0.0.1"]);
  gate.recordLookup("b.example.org", ["1.0.0.2"]);
  gate.recordLookup("c.example.org", ["1.0.0.3"]);
  assert.equal(gate.allowedIpCount(), 2);
  assert.equal(gate.checkConnect("1.0.0.1").allow, false, "the oldest was evicted");
  assert.equal(gate.checkConnect("1.0.0.3").allow, true);
  now += 101;
  assert.equal(gate.checkConnect("1.0.0.3").allow, false, "expired");
});

test("operator deny CIDRs apply on top of every policy", () => {
  const gate = createEgressGate({ policy: normalizeEgressPolicy("egress_allow"), denyCidrs: parseDenyCidrs(["93.184.216.0/24"]) });
  assert.deepEqual(gate.checkConnect("93.184.216.34"), { allow: false, reason: "operator_denied" });
  assert.equal(gate.checkConnect("93.184.217.34").allow, true);
});

test("wrapNetBackend: refusals never reach the inner backend, allowed calls do", async () => {
  const inner = { calls: [], lookup: async (name) => { inner.calls.push(["lookup", name]); return ["93.184.216.34", "10.1.1.1"]; }, connect: (addr) => { inner.calls.push(["connect", addr.host]); return { real: true }; } };
  const decisions = [];
  const net = wrapNetBackend(inner, createEgressGate({ policy: normalizeEgressPolicy({ default: "deny", allow: ["pypi.org"] }) }), { onDecision: (d) => decisions.push(d) });

  await assert.rejects(net.lookup("evil.example.com"), (e) => e.code === "ENOTFOUND");
  assert.deepEqual(inner.calls, [], "a refused name is not resolved at all");

  assert.deepEqual(await net.lookup("pypi.org"), ["93.184.216.34"]);
  assert.deepEqual(inner.calls, [["lookup", "pypi.org"]]);

  let closed = null;
  const refused = net.connect({ host: "10.1.1.1", port: 443 }, { onClose: (e) => { closed = e; } });
  assert.equal(refused.real, undefined);
  await new Promise((r) => setImmediate(r));
  assert.equal(closed?.code, "ECONNREFUSED");
  assert.equal(inner.calls.length, 1, "the refused connect did not reach the inner backend");

  assert.deepEqual(net.connect({ host: "93.184.216.34", port: 443 }, {}), { real: true });
  assert.deepEqual(inner.calls.at(-1), ["connect", "93.184.216.34"]);
  assert.equal(net.udp, undefined, "no UDP method: the connector carries TCP only");
  assert.ok(decisions.some((d) => d.op === "connect" && d.host === "10.1.1.1" && d.allow === false && d.reason === "private_or_reserved"));
});
