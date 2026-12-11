/**
 * @unieai/cac-client — a zero-dependency client for UnieAI Cloud Agent Computer.
 *
 * SERVER-SIDE ONLY. A CAC caller key is a credential for every user of the
 * caller that holds it: it must live in a server's environment and never be
 * shipped to a browser, a mobile app or any other client a user controls.
 * Constructing the client where a DOM exists throws.
 *
 *   const cac = createCacClient({ baseUrl: process.env.CAC_URL, key: process.env.CAC_KEY });
 *   await cac.assertContract({ major: 1, minMinor: 1 });
 *   const alice = cac.forUser("alice");
 *   const sbx = await alice.sandboxes.create({ sessionId: "s1", workspaceMode: "user" });
 *   const run = await alice.exec(sbx.sandbox_id, { command: "echo hi" });
 *   const { stdout, exitCode } = await run.result();
 *
 * Replies are returned in the service's own shape (snake_case), so the API
 * reference (docs/integrating.md, contract/routes.json) applies to them as is.
 * Every failure is a CacError built from the service's error payload.
 */
import { parseSse } from "./sse.mjs";

export { parseSse };

/** The one error type: status, code, reason (details.reason), requestId, details. */
export class CacError extends Error {
  constructor({ status = 0, code = "error", message = code, reason = null, requestId = null, details = null } = {}) {
    super(message);
    this.name = "CacError";
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.requestId = requestId;
    this.details = details;
  }

  /** True for refusals a caller should retry later (capacity, busy, rate). */
  get retryable() {
    return this.status === 503 || this.status === 429 || this.code === "network_error" || this.code === "timeout";
  }

  /** Seconds the service asked to wait, when it said. */
  get retryAfter() {
    const v = Number(this.details?.retry_after);
    return Number.isFinite(v) && v > 0 ? v : null;
  }
}

/** A CacError from a non-2xx response: the service's `{ error: { code, message, status, request_id, details } }`. */
async function errorFrom(res) {
  const requestId = res.headers.get("x-request-id") || null;
  let text = "";
  try { text = await res.text(); } catch { /* nothing to read */ }
  let payload = null;
  try { payload = JSON.parse(text); } catch { /* not JSON */ }
  const e = payload?.error;
  if (e && typeof e === "object") {
    return new CacError({
      status: Number(e.status) || res.status,
      code: String(e.code || `http_${res.status}`),
      message: String(e.message || e.code || res.statusText),
      reason: e.details?.reason ?? null,
      requestId: e.request_id || requestId,
      details: e.details ?? null,
    });
  }
  return new CacError({ status: res.status, code: `http_${res.status}`, message: text.slice(0, 300) || res.statusText, requestId });
}

/**
 * The URL a browser opens for an egress ticket: the service's Wisp URL with
 * `?ticket=` (browsers cannot set WebSocket headers). unkernel:
 * `wispBackend(egressWispUrl(reply))`.
 */
export function egressWispUrl({ url, ticket } = {}) {
  if (typeof url !== "string" || !url || typeof ticket !== "string" || !ticket) throw new TypeError("egressWispUrl: { url, ticket } from mintEgressTicket()");
  const u = new URL(url);
  u.searchParams.set("ticket", ticket);
  return u.toString();
}

const b64 = (data) => (typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data)).toString("base64");
const enc = encodeURIComponent;

function parseContract(s) {
  const m = /^(\d+)\.(\d+)$/.exec(String(s ?? ""));
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/**
 * @param {{ baseUrl: string, key: string, fetch?: typeof fetch, timeoutMs?: number }} opts
 */
export function createCacClient({ baseUrl, key, fetch: fetchImpl = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  if (typeof globalThis.document !== "undefined") {
    throw new Error("@unieai/cac-client is server-side only: a CAC caller key must never reach a browser");
  }
  if (typeof baseUrl !== "string" || !/^https?:\/\//.test(baseUrl)) throw new TypeError("createCacClient: baseUrl must be an http(s) URL");
  if (typeof key !== "string" || !key) throw new TypeError("createCacClient: key is required");
  if (typeof fetchImpl !== "function") throw new TypeError("createCacClient: no fetch available (Node >= 18, or pass { fetch })");
  const root = baseUrl.replace(/\/+$/, "");

  /**
   * One HTTP call. `as`: "json" (default) | "bytes" | "response" (a stream:
   * the timeout then covers only the wait for the headers). `allow`: statuses
   * returned instead of thrown (their JSON body, or null).
   */
  async function request(method, path, { headers = {}, json, body, query, as = "json", allow = [] } = {}) {
    let url = `${root}${path}`;
    if (query) {
      const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
      if ([...qs].length) url += `?${qs}`;
    }
    const h = { authorization: `Bearer ${key}`, ...headers };
    let payload = body;
    if (json !== undefined) {
      h["content-type"] = "application/json";
      payload = JSON.stringify(json);
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, { method, headers: h, body: payload, signal: ac.signal });
    } catch (err) {
      clearTimeout(timer);
      if (ac.signal.aborted) throw new CacError({ code: "timeout", message: `${method} ${path}: no answer within ${timeoutMs} ms` });
      throw new CacError({ code: "network_error", message: `${method} ${path}: ${err?.cause?.code || err?.message || err}` });
    }
    if (as === "response" && res.ok) {
      clearTimeout(timer);
      return res;
    }
    try {
      if (!res.ok && !allow.includes(res.status)) throw await errorFrom(res);
      if (as === "bytes" && res.ok) return new Uint8Array(await res.arrayBuffer());
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    } catch (err) {
      if (err instanceof CacError) throw err;
      if (ac.signal.aborted) throw new CacError({ code: "timeout", message: `${method} ${path}: no answer within ${timeoutMs} ms` });
      throw new CacError({ status: res.status, code: "bad_response", message: `${method} ${path}: ${err?.message || err}` });
    } finally {
      clearTimeout(timer);
    }
  }

  /** An SSE route as an async iterable of `{ event, id, data }` (data JSON-parsed when it is JSON). */
  async function* sse(path, headers) {
    const res = await request("GET", path, { headers: { ...headers, accept: "text/event-stream" }, as: "response" });
    for await (const ev of parseSse(res.body)) {
      let data = ev.data;
      try { data = JSON.parse(ev.data); } catch { /* not JSON: keep the text */ }
      yield { event: ev.event, id: ev.id, data };
    }
  }

  let capsCache = null;
  const client = {
    /** GET /healthz. The body also when the service answers 503 (unhealthy is an answer). */
    health: () => request("GET", "/healthz", { allow: [503] }),

    /** GET /v1/capabilities: service, contract, this caller, its runtimes, features and limits. */
    capabilities: async () => {
      capsCache = await request("GET", "/v1/capabilities");
      return capsCache;
    },

    /**
     * Refuse to run against a contract this code was not written for: a
     * different major, or a minor older than `minMinor`. Returns the capabilities.
     */
    async assertContract({ major, minMinor = 0 } = {}) {
      const caps = capsCache || (await client.capabilities());
      const have = parseContract(caps?.contract);
      if (!have || have.major !== major || have.minor < minMinor) {
        throw new CacError({
          code: "contract_mismatch",
          message: `this client needs CAC contract ${major}.${minMinor} or a later ${major}.x; ${caps?.service || "the service"} at ${root} speaks ${caps?.contract ?? "an unknown contract"}`,
          details: { required: `${major}.${minMinor}`, actual: caps?.contract ?? null },
        });
      }
      return caps;
    },

    /**
     * DELETE /v1/egress/tickets/:jti (contract 1.2): close the ticket's session
     * and refuse every later open. `jti` is in mintEgressTicket()'s reply. A
     * namespaced caller revokes only its own tickets.
     */
    revokeEgressTicket: (jti) => {
      if (typeof jti !== "string" || !jti) throw new TypeError("revokeEgressTicket: jti is required");
      return request("DELETE", `/v1/egress/tickets/${enc(jti)}`);
    },

    /**
     * Everything done on behalf of one user (`x-sandbox-user-id`). `owner` is a
     * shared workspace (`group:<id>`, `project:<id>`, `org:<id>`; sent as
     * `x-workspace-owner`); without it the user's own workspace is used.
     */
    forUser(userId, { owner } = {}) {
      if (typeof userId !== "string" || !userId) throw new TypeError("forUser: userId is required");
      const hdr = { "x-sandbox-user-id": userId, ...(owner ? { "x-workspace-owner": owner } : {}) };
      const u = `/v1/users/${enc(userId)}`;
      const sb = (id) => `/v1/sandboxes/${enc(id)}`;
      const call = (method, path, opts = {}) => request(method, path, { ...opts, headers: { ...hdr, ...(opts.headers || {}) } });

      const sandboxes = {
        /** POST /v1/sandboxes. Reuses this user's sandbox for the session/workspace when there is one. */
        create: (opts = {}) => call("POST", "/v1/sandboxes", {
          json: {
            user_id: userId,
            session_id: opts.sessionId,
            workspace_mode: opts.workspaceMode,
            workspace_owner: owner,
            runtime: opts.runtime,
            runtime_fallback: opts.runtimeFallback,
            resource_quota: opts.resourceQuota,
            ttl_seconds: opts.ttlSeconds,
            idle_timeout_sec: opts.idleTimeoutSec,
            network_policy: opts.networkPolicy,
            image: opts.image,
            metadata: opts.metadata,
            end_user_id: opts.endUserId,
          },
        }),
        /** GET /v1/sandboxes: this user's live sandboxes (`items`). */
        list: () => call("GET", "/v1/sandboxes"),
        /** GET /v1/sessions/:id/sandbox, or null when the session has none. */
        forSession: (sessionId) => call("GET", `/v1/sessions/${enc(sessionId)}/sandbox`, { allow: [404] })
          .then((r) => (r && r.error ? null : r)),
        /** DELETE /v1/sandboxes/:id. The workspace always outlives the sandbox for user-mode sandboxes. */
        release: (id, { keepWorkspace } = {}) => call("DELETE", sb(id), { json: keepWorkspace === undefined ? {} : { keep_workspace: keepWorkspace } }),
        /** POST /v1/sandboxes/:id/touch: "still in use", resets the idle timer. */
        touch: (id) => call("POST", `${sb(id)}/touch`),
      };

      /**
       * POST /v1/sandboxes/:id/exec, then its stream. `events` is the SSE
       * stream (iterate it at most once); `result()` collects it (or the part
       * not yet iterated) into { stdout, stderr, exitCode, signal, error } and
       * rejects when the stream ends without an exit event.
       */
      async function exec(sandboxId, { kind = "bash", command, timeoutMs: execTimeoutMs, cwd, env, stdin, payload = {} } = {}) {
        const started = await call("POST", `${sb(sandboxId)}/exec`, {
          json: { kind, payload: { ...(command !== undefined ? { command } : {}), cwd, env, stdin, ...payload }, timeout_ms: execTimeoutMs },
        });
        const execId = started.exec_id;
        const streamPath = `${sb(sandboxId)}/exec/${enc(execId)}/stream`;
        const acc = { stdout: "", stderr: "", exit: null };
        let settle;
        const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
        done.catch(() => {}); // observed through result(); never an unhandled rejection
        let iterated = false;

        async function* events() {
          if (iterated) throw new CacError({ code: "stream_consumed", message: `exec ${execId}: events can be iterated once` });
          iterated = true;
          let finished = false;
          try {
            for await (const ev of sse(streamPath, hdr)) {
              if (ev.event === "stdout" && typeof ev.data?.data === "string") acc.stdout += ev.data.data;
              else if (ev.event === "stderr" && typeof ev.data?.data === "string") acc.stderr += ev.data.data;
              else if (ev.event === "exit") acc.exit = ev.data || {};
              yield ev;
            }
            finished = true;
            if (!acc.exit) throw new CacError({ code: "stream_ended_without_exit", message: `exec ${execId}: the stream ended without an exit event; the command's outcome is unknown` });
            settle.resolve({ stdout: acc.stdout, stderr: acc.stderr, exitCode: acc.exit.exit_code ?? null, signal: acc.exit.signal ?? null, error: acc.exit.error ?? null });
          } catch (err) {
            settle.reject(err);
            throw err;
          } finally {
            if (!finished) settle.reject(new CacError({ code: "stream_closed", message: `exec ${execId}: the events stream was closed before the exit event` }));
          }
        }

        const iterable = { [Symbol.asyncIterator]: () => events() };
        return {
          execId,
          events: iterable,
          result() {
            if (!iterated) (async () => { for await (const _ of iterable) { /* collected in acc */ } })().catch(() => {});
            return done;
          },
          /** DELETE …/exec/:execId. False when it had already finished. */
          cancel: () => call("DELETE", `${sb(sandboxId)}/exec/${enc(execId)}`, { allow: [404] }).then((r) => r?.cancelled === true),
        };
      }

      const workspace = {
        /** The file's bytes. */
        read: (path) => call("GET", `${u}/workspace/file`, { query: { path }, as: "bytes" }),
        /** Write (create or replace) a file. `allowEmpty` to write 0 bytes on purpose. */
        write: (path, data, { contentType = "application/octet-stream", allowEmpty } = {}) => {
          const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
          return call("POST", `${u}/workspace/file`, {
            query: { path, allowEmpty: allowEmpty ? "1" : undefined },
            headers: { "content-type": contentType }, body: bytes,
          });
        },
        /**
         * Write only if the file still has the content you read (`sha256` of
         * those bytes, as `write`/`stat` report it). A newer write in between
         * is a CacError 409 `file_conflict`.
         */
        writeIfMatch: (path, data, { sha256, contentType = "application/octet-stream" } = {}) => {
          if (!/^[a-f0-9]{64}$/.test(String(sha256 || ""))) throw new TypeError("writeIfMatch: sha256 (hex) of the expected current content is required");
          const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
          return call("POST", `${u}/workspace/file-conditional`, {
            query: { path }, headers: { "content-type": contentType, "x-expected-content-sha256": sha256 }, body: bytes,
          });
        },
        /**
         * Contract 1.3: write with a precondition on the file's version token (`etag`, as
         * `list`/`stat`/`write` report it). `{ ifNoneMatch: true }` creates only;
         * `{ ifMatch: etag }` replaces only that version (`"*"`: only if it exists).
         * A failed precondition is a CacError 412 `precondition_failed` whose
         * `details.etag` is the file's current token (null when it does not exist).
         */
        writeConditional: (path, data, { ifNoneMatch = false, ifMatch, contentType = "application/octet-stream", allowEmpty } = {}) => {
          if (!ifNoneMatch === !ifMatch) throw new TypeError("writeConditional: pass exactly one of ifNoneMatch: true or ifMatch: <etag>");
          const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
          return call("POST", `${u}/workspace/file`, {
            query: { path, allowEmpty: allowEmpty ? "1" : undefined },
            headers: { "content-type": contentType, ...(ifNoneMatch ? { "if-none-match": "*" } : { "if-match": String(ifMatch) }) }, body: bytes,
          });
        },
        /** { exists: true, path, etag?, ... } or { exists: false, path }. */
        stat: (path) => call("GET", `${u}/workspace/stat`, { query: { path }, allow: [404] }),
        /** The workspace listing ({ manifest: { entries } }; each file entry carries `etag` from contract 1.3). */
        list: () => call("GET", `${u}/workspace/manifest`),
        /** `{ ifMatch }` (contract 1.3): delete only that version; otherwise a CacError 412 `precondition_failed`. */
        remove: (path, { ifMatch } = {}) => call("DELETE", `${u}/workspace/file`, { query: { path }, ...(ifMatch ? { headers: { "if-match": String(ifMatch) } } : {}) }),
        mkdir: (path) => call("POST", `${u}/workspace/folder`, { query: { path } }),
        /** Used / limit / remaining bytes. */
        quota: ({ fresh } = {}) => call("GET", `${u}/workspace/quota`, { query: { fresh: fresh ? "1" : undefined } }),
      };

      const terminals = {
        open: (sandboxId, { cols, rows, cwd, env, slot } = {}) => call("POST", `${sb(sandboxId)}/terminals`, { json: { cols, rows, cwd, env, slot } }),
        list: (sandboxId) => call("GET", `${sb(sandboxId)}/terminals`),
        /** SSE: `data` events carry base64 in data.data (also decoded as `bytes`), then `exit`. */
        async *stream(sandboxId, terminalId) {
          for await (const ev of sse(`${sb(sandboxId)}/terminals/${enc(terminalId)}/stream`, hdr)) {
            if (ev.event === "data" && typeof ev.data?.data === "string") yield { ...ev, bytes: new Uint8Array(Buffer.from(ev.data.data, "base64")) };
            else yield ev;
          }
        },
        /** Keystrokes: a string (UTF-8) or bytes; sent base64 as the route expects. */
        input: (sandboxId, terminalId, data) => call("POST", `${sb(sandboxId)}/terminals/${enc(terminalId)}/input`, { json: { data: b64(data) } }),
        resize: (sandboxId, terminalId, cols, rows) => call("POST", `${sb(sandboxId)}/terminals/${enc(terminalId)}/resize`, { json: { cols, rows } }),
        signal: (sandboxId, terminalId, signal = "SIGINT") => call("POST", `${sb(sandboxId)}/terminals/${enc(terminalId)}/signal`, { json: { signal } }),
        close: (sandboxId, terminalId) => call("DELETE", `${sb(sandboxId)}/terminals/${enc(terminalId)}`, { allow: [404] }),
      };

      const processes = {
        start: (sandboxId, { command, args, env, cwd } = {}) => call("POST", `${sb(sandboxId)}/processes`, { json: { command, args, env, cwd } }),
        list: (sandboxId) => call("GET", `${sb(sandboxId)}/processes`),
        /** SSE: stdout / stderr / exit events, replayed from the start. */
        attach: (sandboxId, handle) => sse(`${sb(sandboxId)}/processes/${enc(handle)}/attach`, hdr),
        stdin: (sandboxId, handle, data) => call("POST", `${sb(sandboxId)}/processes/${enc(handle)}/stdin`, { json: { data: String(data) } }),
        /** False when it had already exited. */
        kill: (sandboxId, handle) => call("DELETE", `${sb(sandboxId)}/processes/${enc(handle)}`, { allow: [404] }).then((r) => r?.killed === true),
      };

      /**
       * POST /v1/egress/tickets (contract 1.2): a one-use ticket for the Wisp
       * egress proxy, for THIS user's browser. Hand the browser `wisp_url` (or
       * `url` + `ticket`); never the caller key. `origin` binds the ticket to the
       * page that will use it (recommended). `reusable: true` (requires `origin`)
       * lets the browser reconnect with the same URL until `reusable_until`. `allow` (host names, `*.x.org`)
       * limits where the guest may connect, `ports` which ports; `limits` may
       * only lower the deployment's maximums. CacError 501
       * `egress_proxy_disabled` when the deployment has it off.
       */
      async function mintEgressTicket({ ttlSec, allow, ports, limits, origin, reusable } = {}) {
        const policy = allow !== undefined || ports !== undefined ? { allow, ports } : undefined;
        const reply = await call("POST", "/v1/egress/tickets", { json: { user_id: userId, ttl_sec: ttlSec, policy, limits, origin, reusable } });
        return { ...reply, wisp_url: egressWispUrl(reply) };
      }

      return { userId, owner: owner ?? null, sandboxes, exec, workspace, terminals, processes, mintEgressTicket };
    },
  };
  return client;
}
