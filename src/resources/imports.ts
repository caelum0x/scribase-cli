import type { HttpTransport } from '../client.js';
import { resolveIdempotencyKey } from '../idempotency.js';
import type {
  CreateImportRequest,
  ImportDestination,
  ImportDryRun,
  ImportJob,
  ImportReport,
  PortableIdentifier,
} from '../types.gen.js';

/** One persisted import run, as listed by {@link ImportsResource.history}. */
export interface ImportSummary {
  import_id: PortableIdentifier;
  project_id: PortableIdentifier;
  environment_id: PortableIdentifier;
  source_project_ref: string;
  dry_run: boolean;
  /** Epoch seconds the run was recorded. */
  created_at: number;
  /** Whether verification passed; absent for dry runs. */
  passed?: boolean;
}

/** A persisted run in full: the summary plus the exact body the import returned. */
export interface ImportRecord extends ImportSummary {
  report: ImportReport | ImportDryRun;
}

export interface ImportHistoryParams {
  /** 1..200. */
  limit?: number;
}

/** Where an import reads from. */
export type ImportSource = 'supabase' | 'firebase' | 'instantdb';

/**
 * Optional login proof: `email` alone checks the user's id and password hash
 * arrived unchanged; with `password` it proves a real sign-in succeeds.
 */
export interface ImportLoginProof {
  email: string;
  password?: string;
}

interface ImportRequestCommon {
  destination: ImportDestination;
  /** Copy storage buckets and objects (default true). */
  includeStorage?: boolean;
  verifyLogin?: ImportLoginProof;
}

/** A live Supabase project (the classic request, with optional extras). */
export interface SupabaseImportSource extends ImportRequestCommon {
  source: 'supabase';
  sourceProjectRef: string;
  sourceConnectionString: string;
  sourceServiceKey: string;
}

/** Firebase's project password hash parameters. */
export interface FirebaseHashParameters {
  base64_signer_key: string;
  base64_salt_separator: string;
  rounds: number;
  mem_cost: number;
}

/**
 * A Firebase export: inline text (Firestore NDJSON + `firebase auth:export`
 * JSON) or a folder written by `writeFirebaseExport` under the control plane's
 * `SCRIBASE_IMPORT_EXPORTS_DIR`.
 */
export interface FirebaseImportSource extends ImportRequestCommon {
  source: 'firebase';
  sourceFirebaseProjectId: string;
  sourceExport?: { firestore?: string; auth?: string };
  sourceExportDir?: string;
  sourceHashConfig?: FirebaseHashParameters;
}

/** An InstantDB export: inline `instant-export.json` text or a folder. */
export interface InstantImportSource extends ImportRequestCommon {
  source: 'instantdb';
  sourceInstantAppId: string;
  sourceExport?: { document: string };
  sourceExportDir?: string;
}

export type AnyImportSource = SupabaseImportSource | FirebaseImportSource | InstantImportSource;

/**
 * One table, source versus Scribase, as returned in `verification.tables` of a
 * completed report: the evidence behind the row-count and checksum checks.
 */
export interface ImportTableParity {
  table: string;
  sourceRows: number;
  targetRows: number;
  sourceChecksum: string;
  targetChecksum: string;
  rowsMatch: boolean;
  checksumMatch: boolean;
}

/** Reads the per-table parity from a report, or `[]` when it has none. */
export function tableParity(report: ImportReport): ImportTableParity[] {
  const verification = report.verification as { tables?: unknown } | null | undefined;
  return Array.isArray(verification?.tables) ? (verification.tables as ImportTableParity[]) : [];
}

/**
 * `POST /v1/imports` body. Credentials are sent once to run the migration and
 * are never logged or echoed back in the report.
 *
 * The wire model is the generated {@link CreateImportRequest}; this is the
 * client-facing name for it, so the request shape has one definition.
 */
export type ImportRequest = CreateImportRequest;

// The wire models this resource returns live in the generated contract, and are
// re-exported here so `import { ImportReport } from 'scribase'` keeps working
// without a second, hand-maintained copy that could drift from the OpenAPI.
export type {
  ImportDestination,
  ImportFinding,
  ImportTally,
  ImportVerification,
  ImportVerificationCheck,
  ImportDryRun,
  ImportReport,
  ImportCategory,
  ImportSeverity,
  ImportCheckStatus,
  ImportJob,
  ImportJobError,
} from '../types.gen.js';

/** Options for following a background import to completion. */
export interface ImportWaitOptions {
  /** Poll interval in milliseconds (default 2000, minimum 250). */
  intervalMs?: number;
  /** Called with every progress snapshot, including the final one. */
  onProgress?: (job: ImportJob) => void;
  signal?: AbortSignal;
}

/** Thrown by {@link ImportsResource.wait} when a background import fails. */
export class ImportFailedError extends Error {
  readonly job: ImportJob;

  constructor(job: ImportJob) {
    const first = job.errors[0];
    super(
      first
        ? `import ${job.import_id} failed: ${first.detail}`
        : `import ${job.import_id} failed`,
    );
    this.name = 'ImportFailedError';
    this.job = job;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Imports: migrate a Supabase project, a Firebase export, or an InstantDB
 * export into a Scribase environment, or dry-run the plan first. Everything
 * hits `POST /v1/imports`. A dry run answers with the plan; a full run starts
 * in the background and answers with an {@link ImportJob} whose progress
 * `GET /v1/imports/{id}` reports. Backs
 * `scribase import supabase --project-ref <ref> [--dry-run]`.
 */
export class ImportsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /**
   * `POST /v1/imports` with `dryRun: false` — start the migration in the
   * background and return its {@link ImportJob} (use {@link wait} or
   * {@link run} to follow it).
   */
  async create(
    request: Omit<ImportRequest, 'dryRun'>,
    options?: { signal?: AbortSignal; idempotencyKey?: string },
  ): Promise<ImportJob> {
    return this.#start({ ...request, dryRun: false } satisfies ImportRequest, options);
  }

  /**
   * `POST /v1/imports` with `dryRun: true` — plan the move and return the
   * {@link ImportDryRun} without writing anything.
   */
  async dryRun(
    request: Omit<ImportRequest, 'dryRun'>,
    options?: { signal?: AbortSignal },
  ): Promise<ImportDryRun> {
    const result = await this.#http.send<ImportDryRun>({
      method: 'POST',
      path: '/v1/imports',
      body: { ...request, dryRun: true } satisfies ImportRequest,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /**
   * `POST /v1/imports` for any source — Supabase, Firebase, or InstantDB —
   * started in the background. Returns the {@link ImportJob}.
   */
  async createFrom(
    request: AnyImportSource,
    options?: { signal?: AbortSignal; idempotencyKey?: string },
  ): Promise<ImportJob> {
    return this.#start({ ...request, dryRun: false }, options);
  }

  /** `POST /v1/imports` for any source with `dryRun: true`. Writes nothing. */
  async dryRunFrom(
    request: AnyImportSource,
    options?: { signal?: AbortSignal },
  ): Promise<ImportDryRun> {
    const result = await this.#http.send<ImportDryRun>({
      method: 'POST',
      path: '/v1/imports',
      body: { ...request, dryRun: true },
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /**
   * `GET /v1/imports/{importId}` — a background run's status, phase, counts
   * moved so far, findings, errors, and (once finished) its report. Pass the
   * organization to read a run the control plane has since restarted past
   * from the import history.
   */
  async progress(
    importId: string,
    options?: { organizationId?: PortableIdentifier; signal?: AbortSignal },
  ): Promise<ImportJob> {
    const result = await this.#http.send<ImportJob>({
      method: 'GET',
      path: `/v1/imports/${encodeURIComponent(importId)}`,
      query: { organization_id: options?.organizationId },
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /**
   * Polls {@link progress} until the run finishes. Resolves with the final
   * job (its `report` carries the fail-closed `verdict` and, in
   * `verification.tables`, per-table row counts and checksums); rejects with
   * {@link ImportFailedError} when the run failed.
   */
  async wait(
    importId: string,
    options?: ImportWaitOptions & { organizationId?: PortableIdentifier },
  ): Promise<ImportJob> {
    const interval = Math.max(250, options?.intervalMs ?? 2000);
    for (;;) {
      const job = await this.progress(importId, {
        ...(options?.organizationId ? { organizationId: options.organizationId } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      options?.onProgress?.(job);
      if (job.status === 'succeeded') {
        return job;
      }
      if (job.status === 'failed') {
        throw new ImportFailedError(job);
      }
      await sleep(interval, options?.signal);
    }
  }

  /**
   * Starts a run for any source and follows it to the end: the one-call form
   * of {@link createFrom} plus {@link wait}. Resolves with the finished report.
   */
  async run(request: AnyImportSource, options?: ImportWaitOptions): Promise<ImportReport> {
    const started = await this.createFrom(request, options?.signal ? { signal: options.signal } : {});
    const job = await this.wait(started.import_id, {
      ...options,
      organizationId: request.destination.organizationId,
    });
    if (!job.report) {
      throw new ImportFailedError(job);
    }
    return job.report;
  }

  async #start(
    body: unknown,
    options?: { signal?: AbortSignal; idempotencyKey?: string },
  ): Promise<ImportJob> {
    const result = await this.#http.send<ImportJob>({
      method: 'POST',
      path: '/v1/imports',
      body,
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /** `GET /v1/organizations/{org}/imports` — persisted runs, newest first. */
  async history(
    organizationId: PortableIdentifier,
    params?: ImportHistoryParams,
  ): Promise<ImportSummary[]> {
    const result = await this.#http.send<{ imports: ImportSummary[] }>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}/imports`,
      query: { limit: params?.limit },
    });
    return result.data.imports;
  }

  /** `GET /v1/organizations/{org}/imports/{importId}` — one run in full. */
  async report(
    organizationId: PortableIdentifier,
    importId: PortableIdentifier,
  ): Promise<ImportRecord> {
    const result = await this.#http.send<ImportRecord>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}/imports/${encodeURIComponent(
        importId,
      )}`,
    });
    return result.data;
  }
}
