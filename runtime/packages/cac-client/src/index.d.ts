/**
 * @unieai/cac-client — types for UnieAI Cloud Agent Computer's HTTP API (contract 1.3).
 *
 * SERVER-SIDE ONLY: a caller key must never reach a browser. Replies are the
 * service's own JSON (snake_case); the types below name the fields callers
 * rely on and allow the rest.
 */

export interface CacClientOptions {
  /** e.g. "https://cac.internal:4020" */
  baseUrl: string;
  /** This caller's key (from CAC's operator; CAC only stores its sha256). */
  key: string;
  /** Defaults to globalThis.fetch (Node >= 18). */
  fetch?: typeof fetch;
  /** Per request; for streams, only the wait for the response headers. Default 30000. */
  timeoutMs?: number;
}

export declare class CacError extends Error {
  readonly name: "CacError";
  /** HTTP status; 0 when no response arrived (network_error, timeout). */
  readonly status: number;
  /** The service's error code (e.g. "pool_exhausted", "forbidden", "runtime_unknown"), or a client code. */
  readonly code: string;
  /** details.reason (e.g. "caller_cap", "runtime_not_allowed", "quota_exceeds_caller_limit"), or null. */
  readonly reason: string | null;
  readonly requestId: string | null;
  readonly details: Record<string, unknown> | null;
  /** 503, 429, network errors and timeouts. */
  readonly retryable: boolean;
  /** details.retry_after in seconds, when the service gave one. */
  readonly retryAfter: number | null;
  constructor(init?: { status?: number; code?: string; message?: string; reason?: string | null; requestId?: string | null; details?: Record<string, unknown> | null });
}

export interface RuntimeInfo { name: string; default: boolean; available: boolean; reason: string | null }

export interface Capabilities {
  service: string;
  version: string;
  /** "major.minor" */
  contract: string;
  build: string | null;
  instance: string | null;
  caller: { id: string; namespace: string };
  runtimes: RuntimeInfo[];
  features: {
    terminals: boolean; processes: boolean; agents: boolean; snapshots: boolean;
    workspace_files: boolean; relay: boolean; caller_webhooks: boolean; runtime_selection: boolean;
    /** Contract 1.2. */
    egress_proxy: boolean;
    /** Contract 1.3: If-None-Match / If-Match on the workspace files, `etag` version tokens. */
    workspace_conditional: boolean;
    [feature: string]: boolean;
  };
  /** Contract 1.2: the Wisp egress proxy (url = where a browser connects; null when off). */
  egress_proxy: { enabled: boolean; url: string | null; reusable_tickets: boolean };
  limits: { max_sandboxes: number | null; per_sandbox: { cpus: number | null; memory_mb: number | null } };
}

export interface EgressTicketOptions {
  /** Seconds the browser has to OPEN the WebSocket (default 60; the deployment's maximum applies). */
  ttlSec?: number;
  /** Host names the guest may reach ("example.org", "*.example.org"). Absent = the public internet. */
  allow?: string[];
  /** Ports the guest may reach. Absent = any (except the deployment's denied ports). */
  ports?: number[];
  /** The page origin ("https://app.example") that will open the socket: the upgrade must then carry exactly this Origin. Recommended. */
  origin?: string;
  /** Reconnectable with the same URL (one session at a time) until reusable_until. Requires `origin`. */
  reusable?: boolean;
  /** Lower the deployment's per-session maximums. */
  limits?: { max_streams?: number; max_bytes_up?: number; max_bytes_down?: number; max_session_sec?: number; idle_timeout_sec?: number };
}

export interface EgressTicket {
  /** One use, until expires_at. Treat it like a password until then. */
  ticket: string;
  /** The ticket's id, for revokeEgressTicket(). */
  jti: string;
  /** The Wisp WebSocket URL (ends in "/"). */
  url: string;
  /** `url?ticket=…`, ready for a browser / unkernel's wispBackend(). Added by the client. */
  wisp_url: string;
  /** Deadline to OPEN the socket (for a reusable ticket: the first time). */
  expires_at: string;
  reusable: boolean;
  /** A reusable ticket's absolute end (issue time + max_session_sec); null otherwise. */
  reusable_until: string | null;
  origin: string | null;
  policy: { allow: string[] | null; ports: number[] | null };
  session: { max_streams: number; max_bytes_up: number; max_bytes_down: number; max_session_sec: number; idle_timeout_sec: number };
}

export interface CreateSandboxOptions {
  sessionId?: string;
  /** "user" = the persistent per-user (or shared-owner) workspace; default "ephemeral". */
  workspaceMode?: "user" | "ephemeral";
  /** A runtime name from capabilities().runtimes; default the deployment default. */
  runtime?: string;
  /** Tried in order only when the one before refuses for capacity. */
  runtimeFallback?: string[];
  /** { cpus, memMb, pids }; within this caller's limits.per_sandbox. */
  resourceQuota?: { cpus?: number; memMb?: number; pids?: number };
  ttlSeconds?: number;
  idleTimeoutSec?: number;
  networkPolicy?: string;
  image?: string;
  metadata?: Record<string, unknown>;
  endUserId?: string;
}

export interface SandboxAllocation {
  sandbox_id: string;
  workspace_id: string;
  status: string;
  workspace_mode: "user" | "ephemeral";
  from_pool: boolean;
  /** true when an existing sandbox was handed back. */
  reconnect: boolean;
  ttl_at: string;
  runtime: string | null;
}

export interface SandboxItem {
  sandbox_id: string;
  workspace_id: string;
  user_id: string | null;
  session_id: string | null;
  workspace_owner: string | null;
  status: string;
  runtime: string | null;
  [field: string]: unknown;
}

export interface SseEvent<T = unknown> { event: string; id: string | null; data: T }

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
}

export interface ExecRun {
  execId: string;
  /** The exec's SSE stream (stdout / stderr / heartbeat / exit). Iterate at most once. */
  events: AsyncIterable<SseEvent<{ type: string; seq: number; ts: number; data?: string; exit_code?: number | null; signal?: string | null; error?: string | null }>>;
  /** Collects the stream; rejects (CacError stream_ended_without_exit) if it ends without an exit event. */
  result(): Promise<ExecResult>;
  /** False when it had already finished. */
  cancel(): Promise<boolean>;
}

export interface ExecOptions {
  /** "bash" (default), "python", "file_read", "file_write", "file_edit". */
  kind?: string;
  command?: string;
  timeoutMs?: number;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  /** Extra payload fields for other kinds. */
  payload?: Record<string, unknown>;
}

export interface WriteResult { path: string; size: number; sha256: string; content_type: string; /** Contract 1.3: the version token of what was written (null when it could not be read back). */ etag?: string | null; [field: string]: unknown }

export interface UserScope {
  readonly userId: string;
  readonly owner: string | null;
  sandboxes: {
    create(opts?: CreateSandboxOptions): Promise<SandboxAllocation>;
    list(): Promise<{ items: SandboxItem[]; count: number; [field: string]: unknown }>;
    forSession(sessionId: string): Promise<{ sandbox_id: string | null; workspace_id: string | null; status: string; machine_kind: string | null; runtime: string | null; phase: string } | null>;
    release(sandboxId: string, opts?: { keepWorkspace?: boolean }): Promise<{ released: boolean; sandbox_id: string }>;
    touch(sandboxId: string): Promise<{ sandbox_id: string; touched: boolean }>;
  };
  exec(sandboxId: string, opts: ExecOptions): Promise<ExecRun>;
  workspace: {
    read(path: string): Promise<Uint8Array>;
    write(path: string, data: string | Uint8Array, opts?: { contentType?: string; allowEmpty?: boolean }): Promise<WriteResult>;
    /** `sha256`: hex sha256 of the content you expect to replace. A conflict is CacError 409 "file_conflict". */
    writeIfMatch(path: string, data: string | Uint8Array, opts: { sha256: string; contentType?: string }): Promise<WriteResult>;
    /**
     * Contract 1.3: a precondition on the file's version token (`etag` from list/stat/write).
     * Exactly one of `ifNoneMatch: true` (create only) or `ifMatch` (that version; "*" = exists).
     * A failed precondition is CacError 412 "precondition_failed", `details.etag` = the current token or null.
     */
    writeConditional(path: string, data: string | Uint8Array, opts: { ifNoneMatch?: boolean; ifMatch?: string; contentType?: string; allowEmpty?: boolean }): Promise<WriteResult>;
    stat(path: string): Promise<{ exists: boolean; path: string; etag?: string; [field: string]: unknown }>;
    list(): Promise<{ user_id: string; workspace_owner: string; workspace_mode: string; manifest: { entries: Record<string, unknown>; [field: string]: unknown } }>;
    /** `ifMatch` (contract 1.3): delete only that version; otherwise CacError 412 "precondition_failed". */
    remove(path: string, opts?: { ifMatch?: string }): Promise<{ deleted: boolean; path: string }>;
    mkdir(path: string): Promise<{ created: boolean; path: string; kind: "dir" }>;
    quota(opts?: { fresh?: boolean }): Promise<Record<string, unknown>>;
  };
  terminals: {
    open(sandboxId: string, opts?: { cols?: number; rows?: number; cwd?: string; env?: Record<string, string>; slot?: string }): Promise<{ sandbox_id: string; terminal_id: string; cols: number; rows: number }>;
    list(sandboxId: string): Promise<{ terminals: Array<Record<string, unknown>> }>;
    stream(sandboxId: string, terminalId: string): AsyncIterable<SseEvent & { bytes?: Uint8Array }>;
    input(sandboxId: string, terminalId: string, data: string | Uint8Array): Promise<{ ok: true; bytes: number }>;
    resize(sandboxId: string, terminalId: string, cols: number, rows: number): Promise<{ ok: true; cols: number; rows: number; applied: boolean }>;
    signal(sandboxId: string, terminalId: string, signal?: string): Promise<{ ok: true; signal: string }>;
    close(sandboxId: string, terminalId: string): Promise<{ closed: boolean }>;
  };
  processes: {
    start(sandboxId: string, opts: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }): Promise<{ sandbox_id: string; process_handle: string; started_at: string }>;
    list(sandboxId: string): Promise<{ processes: Array<Record<string, unknown>> }>;
    attach(sandboxId: string, handle: string): AsyncIterable<SseEvent>;
    stdin(sandboxId: string, handle: string, data: string): Promise<{ ok: true; bytes: number }>;
    kill(sandboxId: string, handle: string): Promise<boolean>;
  };
  /** POST /v1/egress/tickets (contract 1.2). CacError 501 "egress_proxy_disabled" when off. */
  mintEgressTicket(opts?: EgressTicketOptions): Promise<EgressTicket>;
}

export interface CacClient {
  /** GET /healthz (also returns the body of a 503: unhealthy is an answer). */
  health(): Promise<Record<string, unknown> & { ok: boolean; version?: string; contract?: string; build?: string | null }>;
  capabilities(): Promise<Capabilities>;
  /** Throws CacError "contract_mismatch" naming both versions unless the service speaks `major`.x with x >= minMinor. */
  assertContract(req: { major: number; minMinor?: number }): Promise<Capabilities>;
  /** `owner`: a shared workspace ("group:<id>", "project:<id>", "org:<id>"). */
  forUser(userId: string, opts?: { owner?: string }): UserScope;
  /** DELETE /v1/egress/tickets/:jti (contract 1.2). */
  revokeEgressTicket(jti: string): Promise<{ jti: string; revoked: true; closed_sessions: number }>;
}

export declare function createCacClient(opts: CacClientOptions): CacClient;

/** `url?ticket=…` for a minted egress ticket. */
export declare function egressWispUrl(ticket: { url: string; ticket: string }): string;

/** The SSE parser the client uses, for byte streams. */
export declare function parseSse(source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string; id: string | null }>;
