import {
  NetworkError,
  ScribaseApiError,
  TimeoutError,
  errorFromResponse,
} from './errors.js';
import { resolveIdempotencyKey } from './idempotency.js';
import type { Operation } from './types.gen.js';
import { OrganizationsResource } from './resources/organizations.js';
import { ProjectsResource } from './resources/projects.js';
import { EnvironmentsResource } from './resources/environments.js';
import { PreviewsResource } from './resources/previews.js';
import { BackupsResource } from './resources/backups.js';
import { RestoresResource } from './resources/restores.js';
import { OperationsResource } from './resources/operations.js';
import { UsageResource } from './resources/usage.js';
import { ExportResource } from './resources/export.js';
import { MigrationsResource } from './resources/migrations.js';
import { AuditResource } from './resources/audit.js';
import { ImportsResource } from './resources/imports.js';
import { InsightsResource } from './resources/insights.js';
import { QueuesResource } from './resources/queues.js';
import { BranchesResource } from './resources/branches.js';
import { AuthResource } from './resources/auth.js';
import { StorageResource } from './resources/storage.js';
import { FunctionsResource } from './resources/functions.js';
import { MetricsResource } from './resources/metrics.js';
import { RealtimeResource } from './resources/realtime.js';
import { DatabaseResource } from './resources/database.js';
import { AccountResource } from './resources/account.js';

/** A bearer token, or a (possibly async) provider that returns a fresh one. */
export type TokenProvider = string | (() => string | Promise<string>);

export interface ScribaseClientOptions {
  /**
   * Installation management endpoint, e.g. `https://api.scribase.com`. The
   * `openapi.yaml` server URL is a placeholder; there is no default here on
   * purpose — pointing an SDK at the wrong control plane is never a convenience.
   */
  baseUrl: string;
  /** Bearer credential presented on every authenticated request. */
  token: TokenProvider;
  /** Override the transport (tests, proxies, non-global fetch). */
  fetch?: typeof fetch;
  /** Per-attempt timeout in milliseconds. Default 30000. */
  timeoutMs?: number;
  /** Max automatic retries for 429/503/network failures. Default 3. */
  maxRetries?: number;
  /** Base delay for exponential backoff in milliseconds. Default 250. */
  retryBaseDelayMs?: number;
  /** Ceiling for a single backoff wait in milliseconds. Default 20000. */
  retryMaxDelayMs?: number;
  /** Extra headers merged into every request (lowest precedence). */
  defaultHeaders?: Record<string, string>;
  /** `User-Agent` value. Default identifies this SDK and version. */
  userAgent?: string;
  /** Injectable clock/sleep for deterministic backoff in tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Internal request description handed to {@link ScribaseClient.send}. */
export interface RequestOptions {
  method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Attach an `Idempotency-Key` header (required by mutating endpoints). */
  idempotencyKey?: string;
  /** Send the `X-Scribase-Organization-ID` scope header. */
  organizationHeader?: string;
  /** Caller cancellation, composed with the per-attempt timeout. */
  signal?: AbortSignal;
  /** Expect a 204 with no body. */
  expectNoContent?: boolean;
}

/** The decoded result of one request, including headers callers care about. */
export interface ApiResult<T> {
  data: T;
  status: number;
  /** `Idempotency-Replayed: true` — the server replayed a prior acceptance. */
  idempotencyReplayed: boolean;
  headers: Headers;
}

/** Minimal transport surface the resource classes depend on. */
export interface HttpTransport {
  send<T>(options: RequestOptions): Promise<ApiResult<T>>;
  /**
   * Fetch a binary resource at an API-relative `path` whose query carries its
   * own authorization (e.g. a signed export download link). Optional so custom
   * transports without binary support keep compiling.
   */
  downloadBlob?(path: string, options?: { signal?: AbortSignal }): Promise<Blob>;
}

/**
 * An accepted mutation (HTTP 202). Every state-changing endpoint returns the
 * async {@link Operation} to poll plus whether this was an idempotent replay.
 */
export interface AcceptedOperation {
  operation: Operation;
  idempotencyReplayed: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_RETRY_MAX_MS = 20_000;
const SDK_VERSION = '0.1.0';

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * The Scribase control-plane client. Zero runtime dependencies: it is a typed
 * wrapper over `fetch` that handles auth, idempotency keys, `problem+json`
 * decoding, and bounded retry with backoff. Resource groups hang off it
 * (`client.environments`, `client.export`, …).
 */
export class ScribaseClient implements HttpTransport {
  readonly #baseUrl: string;
  readonly #token: TokenProvider;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #defaultHeaders: Record<string, string>;
  readonly #userAgent: string;
  readonly #sleep: (ms: number) => Promise<void>;

  readonly organizations: OrganizationsResource;
  readonly projects: ProjectsResource;
  readonly environments: EnvironmentsResource;
  readonly previews: PreviewsResource;
  readonly backups: BackupsResource;
  readonly restores: RestoresResource;
  readonly operations: OperationsResource;
  readonly usage: UsageResource;
  readonly export: ExportResource;
  readonly migrations: MigrationsResource;
  readonly audit: AuditResource;
  readonly imports: ImportsResource;
  readonly insights: InsightsResource;
  readonly queues: QueuesResource;
  readonly branches: BranchesResource;
  readonly auth: AuthResource;
  readonly storage: StorageResource;
  readonly functions: FunctionsResource;
  readonly metrics: MetricsResource;
  readonly realtime: RealtimeResource;
  readonly database: DatabaseResource;
  readonly account: AccountResource;

  constructor(options: ScribaseClientOptions) {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new TypeError(
        'no global fetch found; pass `fetch` in ScribaseClientOptions (Node >= 22.13 has it built in)',
      );
    }
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#token = options.token;
    this.#fetch = fetchImpl;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#retryBaseMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS;
    this.#retryMaxMs = options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_MS;
    this.#defaultHeaders = options.defaultHeaders ?? {};
    this.#userAgent = options.userAgent ?? `scribase-js/${SDK_VERSION}`;
    this.#sleep = options.sleep ?? defaultSleep;

    this.organizations = new OrganizationsResource(this);
    this.projects = new ProjectsResource(this);
    this.environments = new EnvironmentsResource(this);
    this.previews = new PreviewsResource(this);
    this.backups = new BackupsResource(this);
    this.restores = new RestoresResource(this);
    this.operations = new OperationsResource(this);
    this.usage = new UsageResource(this);
    this.export = new ExportResource(this);
    this.migrations = new MigrationsResource(this);
    this.audit = new AuditResource(this);
    this.imports = new ImportsResource(this);
    this.insights = new InsightsResource(this);
    this.queues = new QueuesResource(this);
    this.branches = new BranchesResource(this);
    this.auth = new AuthResource(this);
    this.storage = new StorageResource(this);
    this.functions = new FunctionsResource(this);
    this.metrics = new MetricsResource(this);
    this.realtime = new RealtimeResource(this);
    this.database = new DatabaseResource(this);
    this.account = new AccountResource(this);
  }

  /** Mint an idempotency key using the same generator resources use. */
  idempotencyKey(explicit?: string): string {
    return resolveIdempotencyKey(explicit);
  }

  /**
   * `GET` a binary resource at an API-relative path (signed links carry their
   * own authorization, so no bearer header is sent) and return its bytes.
   */
  async downloadBlob(path: string, options: { signal?: AbortSignal } = {}): Promise<Blob> {
    if (!path.startsWith('/v1/')) {
      throw new TypeError('downloadBlob only follows API-relative /v1/ paths');
    }
    let response: Response;
    try {
      response = await this.#fetch(this.#baseUrl + path, {
        method: 'GET',
        headers: { 'user-agent': this.#userAgent },
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? error;
      }
      throw new NetworkError(`download from ${path} failed`, error);
    }
    if (!response.ok) {
      const body = await readBody(response);
      throw errorFromResponse(
        response.status,
        body,
        parseRetryAfter(response.headers.get('retry-after')),
      );
    }
    return response.blob();
  }

  async send<T>(options: RequestOptions): Promise<ApiResult<T>> {
    const url = this.#buildUrl(options.path, options.query);
    let attempt = 0;
    for (;;) {
      try {
        return await this.#attempt<T>(url, options);
      } catch (error) {
        const retryAfterMs = this.#retryDelay(error, attempt);
        if (retryAfterMs === null || attempt >= this.#maxRetries) {
          throw error;
        }
        await this.#sleep(retryAfterMs);
        attempt += 1;
      }
    }
  }

  async #attempt<T>(url: string, options: RequestOptions): Promise<ApiResult<T>> {
    const headers = await this.#buildHeaders(options);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new TimeoutError(this.#timeoutMs));
    }, this.#timeoutMs);
    const onExternalAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) {
        controller.abort(options.signal.reason);
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let response: Response;
    try {
      // Build init conditionally: exactOptionalPropertyTypes forbids `body: undefined`.
      const init: RequestInit = { method: options.method, headers, signal: controller.signal };
      if (options.body !== undefined) {
        init.body = JSON.stringify(options.body);
      }
      response = await this.#fetch(url, init);
    } catch (error) {
      if (error instanceof TimeoutError) {
        throw error;
      }
      // The per-attempt timeout aborts with a TimeoutError as the reason.
      if (controller.signal.reason instanceof TimeoutError) {
        throw controller.signal.reason;
      }
      // Caller cancellation: surface their reason unchanged, never as a
      // retryable NetworkError.
      if (options.signal?.aborted) {
        throw options.signal.reason ?? error;
      }
      throw new NetworkError(`request to ${url} failed`, error);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }

    return this.#decode<T>(response, options);
  }

  async #decode<T>(
    response: Response,
    options: RequestOptions,
  ): Promise<ApiResult<T>> {
    const idempotencyReplayed =
      (response.headers.get('idempotency-replayed') ?? '').toLowerCase() === 'true';

    if (!response.ok) {
      const body = await readBody(response);
      throw errorFromResponse(
        response.status,
        body,
        parseRetryAfter(response.headers.get('retry-after')),
      );
    }

    if (response.status === 204 || options.expectNoContent) {
      return {
        data: undefined as T,
        status: response.status,
        idempotencyReplayed,
        headers: response.headers,
      };
    }

    const body = (await readBody(response)) as T;
    return { data: body, status: response.status, idempotencyReplayed, headers: response.headers };
  }

  /** Returns a delay in ms to retry, or `null` if the error is not retryable. */
  #retryDelay(error: unknown, attempt: number): number | null {
    if (error instanceof ScribaseApiError && error.retryable) {
      if (error.retryAfterSeconds !== undefined) {
        return Math.min(error.retryAfterSeconds * 1000, this.#retryMaxMs);
      }
      return this.#backoff(attempt);
    }
    if (error instanceof NetworkError) {
      return this.#backoff(attempt);
    }
    return null;
  }

  #backoff(attempt: number): number {
    const exponential = this.#retryBaseMs * 2 ** attempt;
    const capped = Math.min(exponential, this.#retryMaxMs);
    // Full jitter avoids synchronized retries across a fleet of agents.
    return Math.round(Math.random() * capped);
  }

  async #buildHeaders(options: RequestOptions): Promise<Headers> {
    const headers = new Headers(this.#defaultHeaders);
    headers.set('accept', 'application/json');
    headers.set('user-agent', this.#userAgent);
    headers.set('authorization', `Bearer ${await this.#resolveToken()}`);
    if (options.body !== undefined) {
      headers.set('content-type', 'application/json');
    }
    if (options.idempotencyKey !== undefined) {
      headers.set('idempotency-key', options.idempotencyKey);
    }
    if (options.organizationHeader !== undefined) {
      headers.set('x-scribase-organization-id', options.organizationHeader);
    }
    return headers;
  }

  async #resolveToken(): Promise<string> {
    const token = typeof this.#token === 'function' ? await this.#token() : this.#token;
    if (!token) {
      throw new TypeError('token provider returned an empty credential');
    }
    return token;
  }

  #buildUrl(path: string, query?: RequestOptions['query']): string {
    const url = new URL(this.#baseUrl + path);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }
}

function normalizeBaseUrl(raw: string): string {
  let candidate: URL;
  try {
    candidate = new URL(raw);
  } catch {
    throw new TypeError(`invalid baseUrl: ${JSON.stringify(raw)}`);
  }
  if (candidate.protocol !== 'https:' && candidate.protocol !== 'http:') {
    throw new TypeError(`baseUrl must be http(s), got ${candidate.protocol}`);
  }
  return raw.replace(/\/+$/, '');
}

async function readBody(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (text.length === 0) {
    return undefined;
  }
  if (contentType.includes('json')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return text;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const seconds = Number.parseInt(value, 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}
