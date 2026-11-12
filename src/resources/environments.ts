import type { AcceptedOperation, HttpTransport } from '../client.js';
import { resolveIdempotencyKey } from '../idempotency.js';
import type {
  CreateEnvironmentRequest,
  Environment,
  EnvironmentApiKeys,
  ListEnvironmentsResponse,
  Operation,
  PortableIdentifier,
} from '../types.gen.js';

/** The three portable identifiers that address one environment. */
export interface EnvironmentRef {
  organizationId: PortableIdentifier;
  projectId: PortableIdentifier;
  environmentId: PortableIdentifier;
}

export interface ListEnvironmentsParams {
  organizationId: PortableIdentifier;
  /** Narrow to a single project. */
  projectId?: PortableIdentifier;
  /** 1..200, default 100. */
  limit?: number;
}

/** Options common to mutating environment calls. */
export interface MutationOptions {
  /** Explicit idempotency key; one is minted when omitted. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/** Result of {@link EnvironmentsResource.renew}. */
export interface RenewedEnvironment {
  organization_id: PortableIdentifier;
  project_id: PortableIdentifier;
  environment_id: PortableIdentifier;
  ttl_hours: number;
  last_activity_epoch_seconds: number;
  expires_at_epoch_seconds: number;
}

/** Result of {@link EnvironmentsResource.connection}. Server-side only. */
export interface EnvironmentConnection {
  connection_uri: string;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** One service log line. */
export interface LogEntry {
  timestamp_epoch_ms: number;
  level: LogLevel;
  /** Emitting service, e.g. `postgres`, `auth`, `storage`. */
  service: string;
  message: string;
  request_id?: string;
}

/** A page of log lines; pass `next_cursor` back as `cursor` for older lines. */
export interface LogPage {
  items: LogEntry[];
  next_cursor?: string;
}

export interface ListLogsParams {
  /** 1..1000, default 200. */
  limit?: number;
  level?: LogLevel;
  /** Opaque cursor from a previous page's `next_cursor`. */
  cursor?: string;
}

/**
 * Environments — the reconciled, provisioned instances of a project spec. Reads
 * return the full desired/observed state; every mutation returns an
 * {@link AcceptedOperation} to poll via `client.operations.wait`.
 */
export class EnvironmentsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET /v1/environments` — the fleet view across one organization. */
  async list(params: ListEnvironmentsParams): Promise<Environment[]> {
    const result = await this.#http.send<ListEnvironmentsResponse>({
      method: 'GET',
      path: '/v1/environments',
      query: {
        organization_id: params.organizationId,
        project_id: params.projectId,
        limit: params.limit,
      },
    });
    return result.data.environments;
  }

  /** `POST /v1/environments` — provision an environment (async). */
  async create(
    body: CreateEnvironmentRequest,
    options?: MutationOptions,
  ): Promise<AcceptedOperation> {
    const result = await this.#http.send<Operation>({
      method: 'POST',
      path: '/v1/environments',
      body,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return { operation: result.data, idempotencyReplayed: result.idempotencyReplayed };
  }

  /** `GET /v1/organizations/{org}/projects/{project}/environments/{env}`. */
  async get(ref: EnvironmentRef): Promise<Environment> {
    const result = await this.#http.send<Environment>({
      method: 'GET',
      path: environmentPath(ref),
    });
    return result.data;
  }

  /** `DELETE …/environments/{env}` — tear down (async). */
  async delete(ref: EnvironmentRef, options?: MutationOptions): Promise<AcceptedOperation> {
    const result = await this.#http.send<Operation>({
      method: 'DELETE',
      path: environmentPath(ref),
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return { operation: result.data, idempotencyReplayed: result.idempotencyReplayed };
  }

  /** `POST …/environments/{env}/suspend` — stop compute, keep state (async). */
  async suspend(ref: EnvironmentRef, options?: MutationOptions): Promise<AcceptedOperation> {
    return this.#transition(ref, 'suspend', options);
  }

  /** `POST …/environments/{env}/resume` — bring a suspended env back (async). */
  async resume(ref: EnvironmentRef, options?: MutationOptions): Promise<AcceptedOperation> {
    return this.#transition(ref, 'resume', options);
  }

  /**
   * `POST …/environments/{env}/renew` — extend an auto-expiring environment's
   * lifetime to `ttlHours` from now. Returns the new expiry window.
   */
  async renew(
    ref: EnvironmentRef,
    ttlHours: number,
    options?: { signal?: AbortSignal },
  ): Promise<RenewedEnvironment> {
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 65_535) {
      throw new RangeError(`ttlHours must be a positive integer, got ${ttlHours}`);
    }
    const result = await this.#http.send<RenewedEnvironment>({
      method: 'POST',
      path: `${environmentPath(ref)}/renew`,
      body: { ttl_hours: ttlHours },
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /**
   * `GET …/environments/{env}/connection` — the tenant Postgres connection URI.
   * SERVER-SIDE ONLY: the DSN carries a database credential and must never be
   * sent to a browser or logged.
   */
  async connection(ref: EnvironmentRef): Promise<EnvironmentConnection> {
    const result = await this.#http.send<EnvironmentConnection>({
      method: 'GET',
      path: `${environmentPath(ref)}/connection`,
    });
    return result.data;
  }

  /**
   * `GET …/environments/{env}/api-keys` — the client keys an app needs: the API
   * URL, the anon JWT and `sb_publishable_` key (safe to ship in an app), and,
   * for members above viewer, the service_role JWT and `sb_secret_` key.
   * The last two bypass row-level security: keep them server-side.
   * `revealJwtSecret` (owners and admins) also returns the JWT signing secret,
   * for servers that verify session tokens themselves.
   */
  async apiKeys(
    ref: EnvironmentRef,
    options?: { revealJwtSecret?: boolean },
  ): Promise<EnvironmentApiKeys> {
    const result = await this.#http.send<EnvironmentApiKeys>({
      method: 'GET',
      path: `${environmentPath(ref)}/api-keys`,
      ...(options?.revealJwtSecret ? { query: { reveal: 'jwt_secret' } } : {}),
    });
    return result.data;
  }

  /** `GET …/environments/{env}/logs` — most-recent service log lines, newest first. */
  async logs(ref: EnvironmentRef, params?: ListLogsParams): Promise<LogPage> {
    const result = await this.#http.send<LogPage>({
      method: 'GET',
      path: `${environmentPath(ref)}/logs`,
      query: { limit: params?.limit, level: params?.level, from: params?.cursor },
    });
    return result.data;
  }

  async #transition(
    ref: EnvironmentRef,
    action: 'suspend' | 'resume',
    options?: MutationOptions,
  ): Promise<AcceptedOperation> {
    const result = await this.#http.send<Operation>({
      method: 'POST',
      path: `${environmentPath(ref)}/${action}`,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return { operation: result.data, idempotencyReplayed: result.idempotencyReplayed };
  }
}

/** Build the canonical environment path, encoding each portable identifier. */
export function environmentPath(ref: EnvironmentRef): string {
  return (
    `/v1/organizations/${encodeURIComponent(ref.organizationId)}` +
    `/projects/${encodeURIComponent(ref.projectId)}` +
    `/environments/${encodeURIComponent(ref.environmentId)}`
  );
}
