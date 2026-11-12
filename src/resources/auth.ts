import type { HttpTransport } from '../client.js';
import { resolveIdempotencyKey } from '../idempotency.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';

/** The GoTrue-shaped users document embedded under `data` by the users route. */
export interface AuthUsersData {
  /**
   * The environment's auth users, opaque GoTrue user records. Empty when the
   * auth service is unreachable or has no users yet.
   */
  users: unknown[];
}

/** Response of {@link AuthResource.listUsers}. */
export interface AuthUsers {
  /** The GoTrue-shaped users document. */
  data: AuthUsersData;
  /** Human-readable notes; non-empty only when the list was degraded to empty. */
  notes: string[];
}

/** The GoTrue settings document embedded under `data` by the providers route. */
export interface AuthProvidersData {
  /**
   * Configured external providers, keyed by provider name. The value is the
   * provider's opaque configuration flag or object as GoTrue reports it.
   */
  external: Record<string, unknown>;
}

/** Response of {@link AuthResource.listProviders}. */
export interface AuthProviders {
  /** The GoTrue-shaped settings document. */
  data: AuthProvidersData;
  /** Human-readable notes; non-empty only when the settings were degraded. */
  notes: string[];
}

/** One row-level-security policy defined in the tenant database. */
export interface AuthPolicy {
  schema: string;
  table: string;
  name: string;
  /** `SELECT`, `INSERT`, `UPDATE`, `DELETE`, or `ALL`. */
  command: string;
  roles: string[];
  permissive: boolean;
  /** The `USING` expression, or `null` when the policy has none. */
  using: string | null;
  /** The `WITH CHECK` expression, or `null` when the policy has none. */
  check: string | null;
}

/** Response of {@link AuthResource.listPolicies}. */
export interface AuthPolicies {
  policies: AuthPolicy[];
}

/** One external provider in {@link AuthSettingsPatch.external}. */
export interface AuthProviderSettings {
  enabled?: boolean;
  /**
   * The OAuth client id. For native Apple / Google `signInWithIdToken`, every
   * id the app's tokens may carry as `aud`, comma-joined (iOS bundle id; iOS,
   * web and Android Google client ids).
   */
  client_id?: string;
  /** Client secret. Write-only: sealed and never returned; `null` removes it. */
  secret?: string | null;
  /** Skip the id-token nonce check (Google iOS SDK flows without a nonce). */
  skip_nonce_check?: boolean;
  [field: string]: unknown;
}

/**
 * A partial auth settings document for {@link AuthResource.updateConfig}. A
 * field set to `null` is cleared. Each field renders to one `GOTRUE_*` setting
 * of the environment's auth service.
 */
export interface AuthSettingsPatch {
  /**
   * Exposed schemas: the schemas the REST API serves. Unset means
   * `public, graphql_public`. List every schema an app queries with
   * `createClient(url, key, { db: { schema } })`.
   */
  db_schemas?: string[] | null;
  site_url?: string | null;
  uri_allow_list?: string[] | null;
  jwt_exp?: number | null;
  disable_signup?: boolean | null;
  mailer_autoconfirm?: boolean | null;
  sms_autoconfirm?: boolean | null;
  external_email_enabled?: boolean | null;
  external_phone_enabled?: boolean | null;
  external_anonymous_users_enabled?: boolean | null;
  smtp_host?: string | null;
  smtp_port?: number | null;
  smtp_user?: string | null;
  /** Write-only: sealed and never returned. */
  smtp_pass?: string | null;
  smtp_admin_email?: string | null;
  smtp_sender_name?: string | null;
  external?: Record<string, AuthProviderSettings | null>;
}

/** Response of {@link AuthResource.getConfig} and {@link AuthResource.updateConfig}. */
export interface AuthConfig {
  /** The saved, non-secret settings. */
  settings: Record<string, unknown>;
  /** Which secrets are set (never their values). */
  secrets: { smtp_pass: boolean; external: Record<string, boolean> };
  supported_providers: string[];
  apply: {
    version: number;
    applied_version: number;
    status: string;
    /** True until the saved version is live on the auth service. */
    pending: boolean;
    error: string | null;
    operation_id: string | null;
    [field: string]: unknown;
  };
  /** The auth service's live `/settings`, when reachable. */
  live: unknown;
  notes: string[];
}

/**
 * Auth — the auth surface for an environment. Lists the environment's
 * auth users and its configured external providers via the control plane's
 * server-side proxy to the per-env GoTrue admin API. Both reads degrade softly:
 * an unreachable or not-yet-deployed auth service yields an empty document plus
 * `notes` explaining the empty state.
 */
export class AuthResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/auth/users` — the environment's auth users. */
  async listUsers(ref: EnvironmentRef): Promise<AuthUsers> {
    const result = await this.#http.send<AuthUsers>({
      method: 'GET',
      path: `${environmentPath(ref)}/auth/users`,
    });
    return result.data;
  }

  /** `GET …/environments/{env}/auth/providers` — configured external providers. */
  async listProviders(ref: EnvironmentRef): Promise<AuthProviders> {
    const result = await this.#http.send<AuthProviders>({
      method: 'GET',
      path: `${environmentPath(ref)}/auth/providers`,
    });
    return result.data;
  }

  /** `GET …/environments/{env}/auth/config` — saved settings, which secrets are set, live state. */
  async getConfig(ref: EnvironmentRef): Promise<AuthConfig> {
    const result = await this.#http.send<AuthConfig>({
      method: 'GET',
      path: `${environmentPath(ref)}/auth/config`,
    });
    return result.data;
  }

  /**
   * `PATCH …/environments/{env}/auth/config` — merge settings, then deliver
   * them to the environment's auth service. Owner or admin. Poll
   * {@link getConfig} until `apply.pending` is false to know they are live.
   */
  async updateConfig(ref: EnvironmentRef, patch: AuthSettingsPatch): Promise<AuthConfig> {
    const result = await this.#http.send<AuthConfig>({
      method: 'PATCH',
      path: `${environmentPath(ref)}/auth/config`,
      body: patch,
    });
    return result.data;
  }

  /** `POST …/environments/{env}/auth/config/apply` — re-deliver the saved settings. */
  async applyConfig(ref: EnvironmentRef, options?: { idempotencyKey?: string }): Promise<AuthConfig> {
    const result = await this.#http.send<AuthConfig>({
      method: 'POST',
      path: `${environmentPath(ref)}/auth/config/apply`,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
    });
    return result.data;
  }

  /** `GET …/environments/{env}/auth/policies` — the database's RLS policies. */
  async listPolicies(ref: EnvironmentRef): Promise<AuthPolicy[]> {
    const result = await this.#http.send<AuthPolicies>({
      method: 'GET',
      path: `${environmentPath(ref)}/auth/policies`,
    });
    return result.data.policies;
  }
}
