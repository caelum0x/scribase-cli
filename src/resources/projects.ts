import type { HttpTransport } from '../client.js';
import type {
  PortableIdentifier,
  Project,
  PutProjectRequest,
} from '../types.gen.js';

/** A custom domain bound to one of the project's environments. */
export interface CustomDomain {
  domain: string;
  environment_id: PortableIdentifier;
  verified: boolean;
  certificate_state: string;
  /** The DNS TXT record to publish, while verification is pending. */
  verification_txt_record?: string;
}

/** Metrics a per-project override can cap. */
export type QuotaMetric =
  | 'database_gb'
  | 'storage_gb'
  | 'backup_gb'
  | 'preview_environments'
  | 'egress_gb'
  | 'compute_hours'
  | 'rows'
  | 'function_invocations';

export interface ProjectQuotaOverride {
  metric: QuotaMetric;
  label: string;
  unit: string;
  /** Hard cap applied to every environment of the project. */
  cap: number;
  updated_by: string;
  updated_at_epoch_seconds: number;
}

/** Response of {@link ProjectsResource.getQuotas} / {@link ProjectsResource.setQuotas}. */
export interface ProjectQuotas {
  organization_id: string;
  project_id: string;
  overrides: ProjectQuotaOverride[];
  /** Every metric that can be capped, with its label and unit. */
  metrics: Array<{ metric: QuotaMetric; label: string; unit: string }>;
  /** Fraction of a cap at which `usage.threshold_reached` fires (0.8). */
  threshold: number;
}

/** `metric -> cap`, or `null` to remove that override. */
export type QuotaOverrides = Partial<Record<QuotaMetric, number | null>>;

/**
 * Projects — the immutable specification (region + Postgres major) that
 * environments are provisioned against. `put` is idempotent create; the spec
 * cannot be mutated afterwards, only re-confirmed.
 */
export class ProjectsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `PUT /v1/organizations/{org}/projects/{project}` — idempotent create. */
  async put(
    organizationId: PortableIdentifier,
    projectId: PortableIdentifier,
    body: PutProjectRequest,
  ): Promise<Project> {
    const result = await this.#http.send<Project>({
      method: 'PUT',
      path: `/v1/organizations/${encodeURIComponent(
        organizationId,
      )}/projects/${encodeURIComponent(projectId)}`,
      body,
    });
    return result.data;
  }

  /** `GET /v1/organizations/{org}/projects/{project}`. */
  async get(
    organizationId: PortableIdentifier,
    projectId: PortableIdentifier,
  ): Promise<Project> {
    const result = await this.#http.send<Project>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(
        organizationId,
      )}/projects/${encodeURIComponent(projectId)}`,
    });
    return result.data;
  }

  /** `GET /v1/organizations/{org}/projects` — every project the caller may read. */
  async list(organizationId: PortableIdentifier): Promise<Project[]> {
    const result = await this.#http.send<{ items: Project[] }>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}/projects`,
    });
    return result.data.items;
  }

  /** `GET /v1/organizations/{org}/projects/{project}/domains` — custom domains. */
  async listDomains(
    organizationId: PortableIdentifier,
    projectId: PortableIdentifier,
  ): Promise<CustomDomain[]> {
    const result = await this.#http.send<{ items: CustomDomain[] }>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(
        organizationId,
      )}/projects/${encodeURIComponent(projectId)}/domains`,
    });
    return result.data.items;
  }

  /**
   * `GET /v1/organizations/{org}/projects/{project}/quotas` — per-project hard
   * caps. The effective cap on each environment is the lower of the plan cap
   * and the override; `rows` and `function_invocations` are capped only here.
   */
  async getQuotas(
    organizationId: PortableIdentifier,
    projectId: PortableIdentifier,
  ): Promise<ProjectQuotas> {
    const result = await this.#http.send<ProjectQuotas>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(
        organizationId,
      )}/projects/${encodeURIComponent(projectId)}/quotas`,
    });
    return result.data;
  }

  /**
   * `PUT /v1/organizations/{org}/projects/{project}/quotas` — set (number) or
   * clear (`null`) overrides. Owner or admin. Takes effect immediately, and
   * `usage.threshold_reached` / `usage.cap_reached` events are signed and sent
   * to the organization's notification webhook when a tenant crosses them.
   *
   * ```ts
   * await client.projects.setQuotas('agency', 'customer-42', { storage_gb: 5, rows: 100_000 });
   * ```
   */
  async setQuotas(
    organizationId: PortableIdentifier,
    projectId: PortableIdentifier,
    overrides: QuotaOverrides,
  ): Promise<ProjectQuotas> {
    const entries = Object.entries(overrides);
    if (entries.length === 0) {
      throw new RangeError('overrides must name at least one metric');
    }
    for (const [metric, cap] of entries) {
      if (cap !== null && (typeof cap !== 'number' || !Number.isFinite(cap) || cap < 0)) {
        throw new RangeError(`${metric} must be a non-negative number or null`);
      }
    }
    const result = await this.#http.send<ProjectQuotas>({
      method: 'PUT',
      path: `/v1/organizations/${encodeURIComponent(
        organizationId,
      )}/projects/${encodeURIComponent(projectId)}/quotas`,
      body: { overrides },
    });
    return result.data;
  }
}
