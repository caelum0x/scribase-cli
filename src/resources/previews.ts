import type { AcceptedOperation, HttpTransport } from '../client.js';
import { EnvironmentsResource } from './environments.js';
import type { EnvironmentRef, MutationOptions, RenewedEnvironment } from './environments.js';
import type { DataMode, Environment, PortableIdentifier } from '../types.gen.js';

/** Default lifetime for a preview when the caller does not set one (24h). */
export const DEFAULT_PREVIEW_TTL_HOURS = 24;

export interface CreatePreviewRequest {
  organizationId: PortableIdentifier;
  projectId: PortableIdentifier;
  environmentId: PortableIdentifier;
  region: PortableIdentifier;
  postgres_major: 17;
  /** How much data the preview carries. Defaults to `sanitized`. */
  dataMode?: DataMode;
  /** 1..720 hours; defaults to {@link DEFAULT_PREVIEW_TTL_HOURS}. */
  ttlHours?: number;
}

export interface ListPreviewsParams {
  organizationId: PortableIdentifier;
  projectId?: PortableIdentifier;
  limit?: number;
}

/**
 * Previews — ephemeral, TTL-swept environments (`kind: 'preview'`), the
 * per-branch answer to metered branching. This resource is a typed convenience
 * over the environment contract: it forces `kind: 'preview'`, defaults the data
 * mode to `sanitized` (never raw production data by accident), and always sets a
 * TTL so a forgotten preview cannot run forever.
 */
export class PreviewsResource {
  readonly #environments: EnvironmentsResource;

  constructor(http: HttpTransport) {
    this.#environments = new EnvironmentsResource(http);
  }

  /** Provision a preview environment (async). */
  async create(
    request: CreatePreviewRequest,
    options?: MutationOptions,
  ): Promise<AcceptedOperation> {
    return this.#environments.create(
      {
        organization_id: request.organizationId,
        project_id: request.projectId,
        environment_id: request.environmentId,
        kind: 'preview',
        data_mode: request.dataMode ?? 'sanitized',
        region: request.region,
        postgres_major: request.postgres_major,
        ttl_hours: request.ttlHours ?? DEFAULT_PREVIEW_TTL_HOURS,
      },
      options,
    );
  }

  /** List only the preview environments in the organization/project. */
  async list(params: ListPreviewsParams): Promise<Environment[]> {
    const environments = await this.#environments.list({
      organizationId: params.organizationId,
      ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    });
    return environments.filter((environment) => environment.kind === 'preview');
  }

  /** Fetch a single preview environment. */
  async get(ref: EnvironmentRef): Promise<Environment> {
    return this.#environments.get(ref);
  }

  /** Delete a preview immediately rather than waiting for TTL sweep (async). */
  async delete(ref: EnvironmentRef, options?: MutationOptions): Promise<AcceptedOperation> {
    return this.#environments.delete(ref, options);
  }

  /**
   * Extend a preview's lifetime to `ttlHours` (default
   * {@link DEFAULT_PREVIEW_TTL_HOURS}) from now, so an active branch is not
   * swept mid-review.
   */
  async renew(
    ref: EnvironmentRef,
    ttlHours: number = DEFAULT_PREVIEW_TTL_HOURS,
  ): Promise<RenewedEnvironment> {
    return this.#environments.renew(ref, ttlHours);
  }

  /** Remaining lifetime in seconds, or `null` if the preview has no expiry set. */
  remainingSeconds(environment: Environment, now: number = Date.now()): number | null {
    if (environment.expires_at_epoch_seconds === undefined) {
      return null;
    }
    return Math.max(0, environment.expires_at_epoch_seconds - Math.floor(now / 1000));
  }
}
