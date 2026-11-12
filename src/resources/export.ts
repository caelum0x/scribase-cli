import type { HttpTransport } from '../client.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';
import type {
  CreateExportRequest,
  ExportFormat,
  ExportManifest,
  ExportResult,
  PortableIdentifier,
} from '../types.gen.js';
import type { ProjectRef } from './branches.js';

/** Body of {@link ExportResource.createForProject}. */
export interface ProjectExportRequest {
  /** The environment whose database is dumped into the bundle. */
  sourceEnvironmentId: PortableIdentifier;
  /** Defaults to `compose` on the server. */
  format?: ExportFormat;
}

/** Lifecycle of a registered export bundle. */
export type ExportState = 'requested' | 'running' | 'available' | 'failed' | 'expired';

/**
 * One export in the control plane's export registry
 * (`GET …/projects/{project}/exports`, `GET /v1/organizations/{org}/exports/{id}`).
 * `download_url` is an API-relative, time-limited signed link present once the
 * bundle is `available`; follow it with {@link ExportResource.download}.
 */
export interface ExportRecord {
  export_id: PortableIdentifier;
  project: { organization_id: PortableIdentifier; project_id: PortableIdentifier };
  source_environment_id: PortableIdentifier;
  state: ExportState | (string & {});
  format: ExportFormat | (string & {});
  include_data: boolean;
  include_storage: boolean;
  created_at_epoch_seconds: number;
  total_size_bytes: number;
  sha256: string;
  postgres_major: number;
  artifacts: unknown[];
  boots_elsewhere: boolean;
  storage_object_count: number;
  expires_at_epoch_seconds?: number;
  boot_check?: string;
  error?: string;
  download_url?: string;
}

/** `GET …/projects/{project}/exports` body. */
export interface ListExportsResponse {
  items: ExportRecord[];
}

/**
 * `POST …/environments/{env}/exports` body. The wire model is the generated
 * {@link CreateExportRequest}; this is the client-facing name for it.
 *
 * "No export path" is the competitor's structural weakness; a *runnable* export
 * is the answer, so a bundle boots from either a Docker Compose file or a
 * Kustomize overlay (see {@link ExportFormat}).
 */
export type ExportRequest = CreateExportRequest;

// The export wire models live in the generated contract, re-exported here so a
// consumer imports one definition that mirrors `crates/export`'s manifest.
export type {
  ExportFormat,
  ExportIntegrityClaim,
  ExportDatabaseArtifact,
  ExportStorageSummary,
  ExportManifestSignature,
  ExportManifest,
  ExportResult,
} from '../types.gen.js';

/**
 * Export bundles for one environment. `create` assembles a runnable bundle and
 * a signed manifest and returns both. Backs `scribase export`.
 */
export class ExportResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `POST …/environments/{env}/exports` — assemble a signed, runnable bundle. */
  async create(
    ref: EnvironmentRef,
    request: ExportRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ExportResult> {
    const result = await this.#http.send<ExportResult>({
      method: 'POST',
      path: `${environmentPath(ref)}/exports`,
      body: request,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /**
   * `POST /v1/organizations/{org}/projects/{project}/export` — the
   * project-scoped form: the source environment travels in the body.
   */
  async createForProject(
    ref: ProjectRef,
    request: ProjectExportRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ExportResult> {
    const result = await this.#http.send<ExportResult>({
      method: 'POST',
      path: `${projectPath(ref)}/export`,
      body: {
        source_environment_id: request.sourceEnvironmentId,
        ...(request.format !== undefined ? { format: request.format } : {}),
      },
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /**
   * `GET /v1/organizations/{org}/projects/{project}/exports` — the project's
   * registered exports, newest first, each with its state and (once available)
   * a signed `download_url`.
   */
  async list(ref: ProjectRef): Promise<ExportRecord[]> {
    const result = await this.#http.send<ListExportsResponse>({
      method: 'GET',
      path: `${projectPath(ref)}/exports`,
    });
    return result.data.items;
  }

  /**
   * `GET /v1/organizations/{org}/exports/{exportId}` — one registered export,
   * with a freshly signed `download_url` when the bundle is available.
   */
  async getManifest(
    organizationId: PortableIdentifier,
    exportId: PortableIdentifier,
  ): Promise<ExportRecord> {
    const result = await this.#http.send<ExportRecord>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}/exports/${encodeURIComponent(
        exportId,
      )}`,
    });
    return result.data;
  }

  /**
   * The absolute-path signed download link for an available export, or `null`
   * while the bundle is still being built (or after it failed or expired).
   * Links are short-lived; call this right before downloading.
   */
  async downloadUrl(
    organizationId: PortableIdentifier,
    exportId: PortableIdentifier,
  ): Promise<string | null> {
    const record = await this.getManifest(organizationId, exportId);
    return record.state === 'available' && record.download_url ? record.download_url : null;
  }

  /**
   * Download an available export bundle (`.tar.gz`) as a Blob by following a
   * freshly signed `GET /v1/organizations/{org}/exports/{id}/download` link.
   * Rejects when the export is not available yet.
   */
  async download(
    organizationId: PortableIdentifier,
    exportId: PortableIdentifier,
    options?: { signal?: AbortSignal },
  ): Promise<Blob> {
    const url = await this.downloadUrl(organizationId, exportId);
    if (url === null) {
      throw new Error(`export ${exportId} is not available for download yet`);
    }
    if (!this.#http.downloadBlob) {
      throw new TypeError('the configured transport cannot download binary content');
    }
    return this.#http.downloadBlob(url, options);
  }
}

function projectPath(ref: ProjectRef): string {
  return (
    `/v1/organizations/${encodeURIComponent(ref.organizationId)}` +
    `/projects/${encodeURIComponent(ref.projectId)}`
  );
}
