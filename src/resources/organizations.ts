import type { HttpTransport } from '../client.js';
import { resolveIdempotencyKey } from '../idempotency.js';
import type { MutationOptions } from './environments.js';
import type {
  Membership,
  Role,
  Organization,
  PortableIdentifier,
  PutMembershipRequest,
  PutOrganizationRequest,
} from '../types.gen.js';

/** An organization the caller belongs to, with the caller's role in it. */
export interface OrganizationSummary {
  organization_id: PortableIdentifier;
  display_name: string;
  role: Role;
}

/** Body of {@link OrganizationsResource.update}. */
export interface UpdateOrganizationRequest {
  /** New human-readable name, 1..200 characters. */
  display_name: string;
}

/** Result of {@link OrganizationsResource.scheduleDeletion}. */
export interface ScheduledDeletion {
  scheduled: true;
  organization_id: PortableIdentifier;
  replayed: boolean;
}

export interface NotificationSettings {
  emails_enabled: boolean;
  security_alerts_enabled: boolean;
  /** Epoch seconds of the last change. */
  updated_at: number;
  webhook_url?: string;
  updated_by?: string;
}

export interface PutNotificationSettingsRequest {
  emails_enabled: boolean;
  security_alerts_enabled: boolean;
  /** HTTPS endpoint for operational notifications; omit to clear. */
  webhook_url?: string;
}

export type ApiKeyScope = 'read' | 'deploy' | 'admin';

/** A scoped agent token. The cleartext `secret` is present only on create. */
export interface ApiKey {
  api_key_id: PortableIdentifier;
  organization_id: PortableIdentifier;
  name: string;
  scopes: ApiKeyScope[];
  created_at_epoch_seconds: number;
  last_used_epoch_seconds?: number;
  /** Returned exactly once, by {@link OrganizationsResource.createApiKey}. */
  secret?: string;
}

export interface CreateApiKeyRequest {
  /** 1..120 characters. */
  name: string;
  /** Non-empty subset of `read`, `deploy`, `admin`. */
  scopes: ApiKeyScope[];
}

export interface RevokedApiKey {
  api_key_id: PortableIdentifier;
  revoked: true;
  replayed: boolean;
}

/** An operational governance rule (which actions need approval or are denied). */
export interface OrgPolicy {
  policy_id: PortableIdentifier;
  action: string;
  description: string;
  effect: string;
  applies_to_kinds: string[];
}

/** One MCP tool this deployment exposes to agents. */
export interface McpTool {
  name: string;
  description?: string;
  [key: string]: unknown;
}

/**
 * Organizations and their memberships.
 *
 * `put` is the bootstrap: it idempotently creates an organization with the
 * caller as initial owner and requires only a verified identity, not a
 * pre-existing membership. `putMembership` idempotently sets one subject's role.
 */
/** One signed delivery of a control-plane event to the notification webhook. */
export interface EventDelivery {
  delivery_id: string;
  event_id: string;
  /** `usage.threshold_reached`, `usage.cap_reached`, or `webhook.test`. */
  event_type: string;
  target_url: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  last_status_code: number | null;
  last_error: string | null;
  created_epoch_seconds: number;
  delivered_epoch_seconds: number | null;
  next_attempt_epoch_seconds: number | null;
  /** The exact signed body. */
  payload: {
    id: string;
    type: string;
    created_epoch_seconds: number;
    organization_id: string;
    project_id: string | null;
    environment_id: string | null;
    data: Record<string, unknown>;
  };
}

export interface EventDeliveryList {
  deliveries: EventDelivery[];
  webhook_configured: boolean;
  max_attempts: number;
}

/** The HMAC key for `Scribase-Signature` (`t=<unix>,v1=<hex HMAC-SHA256(secret, t.body)>`). */
export interface EventSigningSecret {
  secret: string;
  rotated: boolean;
  header: string;
  scheme: string;
}

export class OrganizationsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `PUT /v1/organizations/{id}` — create-or-confirm; caller becomes owner. */
  async put(
    organizationId: PortableIdentifier,
    body: PutOrganizationRequest,
  ): Promise<Organization> {
    const result = await this.#http.send<Organization>({
      method: 'PUT',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}`,
      body,
    });
    return result.data;
  }

  /**
   * `PATCH /v1/organizations/{id}` — rename an organization (owner or admin).
   * Returns the updated organization record.
   */
  async update(
    organizationId: PortableIdentifier,
    body: UpdateOrganizationRequest,
    options?: MutationOptions,
  ): Promise<Organization> {
    const result = await this.#http.send<Organization>({
      method: 'PATCH',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}`,
      body,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /** `GET /v1/organizations/{id}` — visible to a current member. */
  async get(organizationId: PortableIdentifier): Promise<Organization> {
    const result = await this.#http.send<Organization>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}`,
    });
    return result.data;
  }

  /** `PUT /v1/organizations/{id}/memberships` — add or change a subject's role. */
  async putMembership(
    organizationId: PortableIdentifier,
    body: PutMembershipRequest,
  ): Promise<Membership> {
    const result = await this.#http.send<Membership>({
      method: 'PUT',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}/memberships`,
      body,
    });
    return result.data;
  }

  /** `GET /v1/organizations` — every organization the caller belongs to. */
  async list(): Promise<OrganizationSummary[]> {
    const result = await this.#http.send<{ items: OrganizationSummary[] }>({
      method: 'GET',
      path: '/v1/organizations',
    });
    return result.data.items;
  }

  /** `GET /v1/organizations/{id}/memberships` — every member and role. */
  async listMemberships(organizationId: PortableIdentifier): Promise<Membership[]> {
    const result = await this.#http.send<{ items: Membership[] }>({
      method: 'GET',
      path: `${orgPath(organizationId)}/memberships`,
    });
    return result.data.items;
  }

  /**
   * `DELETE /v1/organizations/{id}` — schedule the organization for deletion
   * (owner only). Irreversible once the grace window lapses; confirm with a
   * human before calling.
   */
  async scheduleDeletion(
    organizationId: PortableIdentifier,
    options?: MutationOptions,
  ): Promise<ScheduledDeletion> {
    const result = await this.#http.send<ScheduledDeletion>({
      method: 'DELETE',
      path: orgPath(organizationId),
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /** `GET /v1/organizations/{id}/notification-settings`. */
  async getNotificationSettings(organizationId: PortableIdentifier): Promise<NotificationSettings> {
    const result = await this.#http.send<NotificationSettings>({
      method: 'GET',
      path: `${orgPath(organizationId)}/notification-settings`,
    });
    return result.data;
  }

  /** `PUT /v1/organizations/{id}/notification-settings` — replace preferences. */
  async putNotificationSettings(
    organizationId: PortableIdentifier,
    body: PutNotificationSettingsRequest,
    options?: MutationOptions,
  ): Promise<NotificationSettings> {
    const result = await this.#http.send<NotificationSettings>({
      method: 'PUT',
      path: `${orgPath(organizationId)}/notification-settings`,
      body,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /** `GET /v1/organizations/{id}/api-keys` — active scoped agent tokens. */
  async listApiKeys(organizationId: PortableIdentifier): Promise<ApiKey[]> {
    const result = await this.#http.send<{ items: ApiKey[] }>({
      method: 'GET',
      path: `${orgPath(organizationId)}/api-keys`,
    });
    return result.data.items;
  }

  /**
   * `POST /v1/organizations/{id}/api-keys` — mint a scoped agent token. The
   * returned `secret` is shown exactly once; store it in a secret manager.
   */
  async createApiKey(
    organizationId: PortableIdentifier,
    body: CreateApiKeyRequest,
    options?: MutationOptions,
  ): Promise<ApiKey> {
    if (body.scopes.length === 0) {
      throw new RangeError('an API key needs at least one scope');
    }
    // The control plane requires an Idempotency-Key on API key creation.
    const result = await this.#http.send<ApiKey>({
      method: 'POST',
      path: `${orgPath(organizationId)}/api-keys`,
      body,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /** `DELETE /v1/organizations/{id}/api-keys/{keyId}` — revoke a token. */
  async revokeApiKey(
    organizationId: PortableIdentifier,
    apiKeyId: PortableIdentifier,
    options?: MutationOptions,
  ): Promise<RevokedApiKey> {
    const result = await this.#http.send<RevokedApiKey>({
      method: 'DELETE',
      path: `${orgPath(organizationId)}/api-keys/${encodeURIComponent(apiKeyId)}`,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /** `GET /v1/organizations/{id}/policies` — governance policies. */
  async listPolicies(organizationId: PortableIdentifier): Promise<OrgPolicy[]> {
    const result = await this.#http.send<{ items: OrgPolicy[] }>({
      method: 'GET',
      path: `${orgPath(organizationId)}/policies`,
    });
    return result.data.items;
  }

  /** `GET /v1/organizations/{id}/mcp/tools` — MCP tools this deployment exposes. */
  async listMcpTools(organizationId: PortableIdentifier): Promise<McpTool[]> {
    const result = await this.#http.send<{ tools: McpTool[] }>({
      method: 'GET',
      path: `${orgPath(organizationId)}/mcp/tools`,
    });
    return result.data.tools;
  }

  /** `GET /v1/organizations/{org}/event-deliveries` — recent usage-event deliveries. */
  async eventDeliveries(
    organizationId: PortableIdentifier,
    options?: { limit?: number },
  ): Promise<EventDeliveryList> {
    const result = await this.#http.send<EventDeliveryList>({
      method: 'GET',
      path: `${orgPath(organizationId)}/event-deliveries`,
      ...(options?.limit !== undefined ? { query: { limit: options.limit } } : {}),
    });
    return result.data;
  }

  /** `POST /v1/organizations/{org}/event-deliveries/test` — send a signed `webhook.test` now. */
  async sendTestEvent(organizationId: PortableIdentifier): Promise<EventDelivery> {
    const result = await this.#http.send<EventDelivery>({
      method: 'POST',
      path: `${orgPath(organizationId)}/event-deliveries/test`,
    });
    return result.data;
  }

  /**
   * Reveal (`GET`, created on first use) or rotate (`POST`) the secret that
   * signs event deliveries. Owner or admin.
   */
  async eventSigningSecret(
    organizationId: PortableIdentifier,
    options?: { rotate?: boolean },
  ): Promise<EventSigningSecret> {
    const result = await this.#http.send<EventSigningSecret>({
      method: options?.rotate === true ? 'POST' : 'GET',
      path: `${orgPath(organizationId)}/notification-settings/signing-secret`,
    });
    return result.data;
  }
}

function orgPath(organizationId: PortableIdentifier): string {
  return `/v1/organizations/${encodeURIComponent(organizationId)}`;
}
