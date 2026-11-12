import type { HttpTransport } from '../client.js';
import { resolveIdempotencyKey } from '../idempotency.js';
import type { MutationOptions } from './environments.js';

/** The caller's profile. Unset fields are `null`, not absent. */
export interface AccountProfile {
  subject: string;
  display_name: string | null;
  full_name: string | null;
}

/** Fields to change; an omitted field is left as it is. */
export interface UpdateAccountProfileRequest {
  display_name?: string;
  full_name?: string;
}

/** Personal access token metadata (never the secret). */
export interface PersonalAccessToken {
  id: string;
  name: string;
  /** The first characters of the token, to recognize it in a list. */
  token_prefix: string;
  created_at: number | null;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
}

/** A newly minted token. `token` is shown exactly once. */
export interface CreatedPersonalAccessToken {
  id: string;
  name: string;
  token: string;
  token_prefix: string;
  created_at: number | null;
  expires_at: number | null;
}

export interface CreatePersonalAccessTokenRequest {
  /** 1..200 characters. */
  name: string;
  /** Lifetime in whole days; omit for a non-expiring token. */
  expires_in_days?: number;
}

export interface MfaFactor {
  id: string;
  type: string;
  created_at: number | null;
  /** Label chosen at enrollment, e.g. "Work phone". */
  friendly_name?: string | null;
  /** Only `verified` factors protect the account. */
  status?: 'verified' | 'unverified';
  last_used_at?: number | null;
}

/**
 * A started TOTP enrollment. `secret` and `otpauth_uri` are returned exactly
 * once: render the URI as a QR code (or show the secret for manual entry), then
 * confirm with {@link AccountResource.verifyFactor}.
 */
export interface MfaEnrollment {
  id: string;
  type: 'totp';
  status: 'unverified';
  friendly_name: string | null;
  secret: string;
  otpauth_uri: string;
  issuer: string;
  account_name: string;
  algorithm: 'SHA1';
  digits: number;
  period: number;
  created_at: number;
}

/** Result of {@link AccountResource.challenge}: the session is stepped up. */
export interface MfaChallengeResult {
  aal: 'aal2';
  factor_id: string;
  verified_at: number;
  expires_at: number;
}

export interface AccountSession {
  id: string;
  created_at: number | null;
  last_seen_epoch_seconds: number | null;
  user_agent: string | null;
  ip: string | null;
}

/** MFA and session overview. Both may be delegated to the OIDC provider. */
export interface AccountSecurity {
  subject: string;
  mfa: { managed_externally: boolean; provider: string | null; factors: MfaFactor[] };
  sessions: { managed_externally: boolean; provider: string | null; items: AccountSession[] };
  notes: string;
  /** Control-plane mode only: which listed session made this request. */
  current_session_id?: string | null;
  /** Control-plane mode only: until when this session satisfies MFA step-up. */
  step_up_expires_at?: number | null;
  step_up_window_seconds?: number;
}

/**
 * Account — the caller's own identity: profile, security overview, and
 * personal access tokens. Org-less: these routes authenticate identity only.
 */
export class AccountResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET /v1/account`. */
  async get(): Promise<AccountProfile> {
    const result = await this.#http.send<AccountProfile>({ method: 'GET', path: '/v1/account' });
    return result.data;
  }

  /** `PATCH /v1/account` — change the given profile fields. */
  async update(
    body: UpdateAccountProfileRequest,
    options?: MutationOptions,
  ): Promise<AccountProfile> {
    const result = await this.#http.send<AccountProfile>({
      method: 'PATCH',
      path: '/v1/account',
      body,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /** `GET /v1/account/security` — MFA factors and active sessions. */
  async security(): Promise<AccountSecurity> {
    const result = await this.#http.send<AccountSecurity>({
      method: 'GET',
      path: '/v1/account/security',
    });
    return result.data;
  }

  /** `DELETE /v1/account/security/sessions/{id}` — sign one session out. */
  async revokeSession(sessionId: string): Promise<{ id: string; removed: true }> {
    const result = await this.#http.send<{ id: string; removed: true }>({
      method: 'DELETE',
      path: `/v1/account/security/sessions/${encodeURIComponent(sessionId)}`,
    });
    return result.data;
  }

  /**
   * `DELETE /v1/account/security/factors/{id}` — unenroll a factor. Requires a
   * recent {@link challenge} while the account has a verified factor.
   */
  async removeFactor(factorId: string): Promise<{ id: string; removed: true }> {
    const result = await this.#http.send<{ id: string; removed: true }>({
      method: 'DELETE',
      path: `/v1/account/security/factors/${encodeURIComponent(factorId)}`,
    });
    return result.data;
  }

  /** `POST /v1/account/security/factors` — start TOTP (authenticator app) enrollment. */
  async enrollFactor(body: { friendly_name?: string } = {}): Promise<MfaEnrollment> {
    const result = await this.#http.send<MfaEnrollment>({
      method: 'POST',
      path: '/v1/account/security/factors',
      body: { factor_type: 'totp', ...body },
    });
    return result.data;
  }

  /** `POST /v1/account/security/factors/{id}/verify` — confirm the first code. */
  async verifyFactor(
    factorId: string,
    body: { code: string; friendly_name?: string },
  ): Promise<MfaFactor> {
    const result = await this.#http.send<MfaFactor>({
      method: 'POST',
      path: `/v1/account/security/factors/${encodeURIComponent(factorId)}/verify`,
      body,
    });
    return result.data;
  }

  /**
   * `POST /v1/account/security/challenge` — verify a code to step up the current
   * session for sensitive operations (token creation, factor removal).
   */
  async challenge(body: { code: string; factor_id?: string }): Promise<MfaChallengeResult> {
    const result = await this.#http.send<MfaChallengeResult>({
      method: 'POST',
      path: '/v1/account/security/challenge',
      body,
    });
    return result.data;
  }

  /** `GET /v1/account/tokens` — personal access tokens (metadata only). */
  async listTokens(): Promise<PersonalAccessToken[]> {
    const result = await this.#http.send<{ tokens: PersonalAccessToken[] }>({
      method: 'GET',
      path: '/v1/account/tokens',
    });
    return result.data.tokens;
  }

  /** `POST /v1/account/tokens` — mint a token; the secret is returned once. */
  async createToken(
    body: CreatePersonalAccessTokenRequest,
    options?: MutationOptions,
  ): Promise<CreatedPersonalAccessToken> {
    const result = await this.#http.send<CreatedPersonalAccessToken>({
      method: 'POST',
      path: '/v1/account/tokens',
      body,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /** `DELETE /v1/account/tokens/{id}` — revoke a token. */
  async revokeToken(
    tokenId: string,
    options?: MutationOptions,
  ): Promise<{ id: string; revoked: true }> {
    const result = await this.#http.send<{ id: string; revoked: true }>({
      method: 'DELETE',
      path: `/v1/account/tokens/${encodeURIComponent(tokenId)}`,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }
}
