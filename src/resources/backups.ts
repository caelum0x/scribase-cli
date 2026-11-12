import type { HttpTransport } from '../client.js';
import { resolveIdempotencyKey } from '../idempotency.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef, MutationOptions } from './environments.js';
import type { EnvironmentReference, PortableIdentifier } from '../types.gen.js';

/**
 * Lifecycle of a durable backup record. Only `available` backups can be
 * restored: the control plane refuses to restore a backup that has not
 * produced verified evidence (`backup_not_restorable`).
 */
export type BackupStatus = 'pending' | 'available' | 'failed' | 'deleted';

/** Where the backup's bytes were uploaded, when object storage is configured. */
export interface BackupObjectLocation {
  bucket: string;
  key: string;
  uploaded_at_epoch_seconds: number;
}

/**
 * One durable backup, exactly as `crates/control-api` renders it
 * (`backup_json`). Optional fields are omitted by the server — never `null` —
 * until the backup worker has produced them.
 */
export interface Backup {
  backup_id: PortableIdentifier;
  environment: EnvironmentReference;
  status: BackupStatus;
  /** Dump format, e.g. `pg_dump-custom`. */
  format: string;
  size_bytes: number;
  created_at_epoch_seconds: number;
  /** Lowercase hex SHA-256 of the backup artifact. */
  sha256?: string;
  object?: BackupObjectLocation;
  /** When the backup's integrity was verified; absent until verified. */
  verified_at_epoch_seconds?: number;
}

/** `GET …/environments/{env}/backups` body. */
export interface ListBackupsResponse {
  items: Backup[];
}

export interface ListBackupsParams {
  /** 1..200, server default 50. */
  limit?: number;
}

export interface CreateBackupOptions extends MutationOptions {
  /**
   * Portable backup identifier. The server takes it from the `Idempotency-Key`
   * header, so a retried create with the same id is a no-op rather than a new
   * row. Defaults to a freshly minted key.
   */
  backupId?: PortableIdentifier;
}

/** Status of a restore request (`restore_json`). */
export type RestoreStatus = 'pending' | 'restored' | 'failed';

/**
 * A restore of a verified backup into a target environment, as the control
 * plane records it. A restore never overwrites its source: `source` is where the
 * backup was taken, `target` is where it lands. Evidence fields appear once the
 * restore worker has finished and proven the result.
 */
export interface Restore {
  id: PortableIdentifier;
  source: EnvironmentReference;
  target: EnvironmentReference;
  source_backup_id: PortableIdentifier;
  status: RestoreStatus;
  created_at_epoch_seconds: number;
  /** Relations present after restore (evidence). */
  relation_count?: number;
  /** Relations with row-level security enabled after restore (evidence). */
  rls_relation_count?: number;
  /** Lowercase hex SHA-256 of the restore evidence document. */
  evidence_sha256?: string;
  restored_at_epoch_seconds?: number;
}

/** An accepted restore (HTTP 202) plus whether it was an idempotent replay. */
export interface AcceptedRestore {
  restore: Restore;
  idempotencyReplayed: boolean;
}

/**
 * Backups for one environment: list them, record a new one, read one, and
 * restore a verified backup into another environment in the same project.
 */
export class BackupsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/backups` — newest first. */
  async list(ref: EnvironmentRef, params?: ListBackupsParams): Promise<Backup[]> {
    const result = await this.#http.send<ListBackupsResponse>({
      method: 'GET',
      path: `${environmentPath(ref)}/backups`,
      query: { limit: params?.limit },
    });
    return result.data.items;
  }

  /** `POST …/environments/{env}/backups` — record a new pending backup. */
  async create(ref: EnvironmentRef, options?: CreateBackupOptions): Promise<Backup> {
    const result = await this.#http.send<Backup>({
      method: 'POST',
      path: `${environmentPath(ref)}/backups`,
      body: {},
      idempotencyKey: resolveIdempotencyKey(options?.backupId ?? options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /**
   * `GET /v1/organizations/{org}/projects/{project}/backups/{backupId}?environment={env}`
   * — one backup record. A backup id is unique only within its environment, so
   * the environment travels as a query parameter.
   */
  async get(ref: EnvironmentRef, backupId: PortableIdentifier): Promise<Backup> {
    const result = await this.#http.send<Backup>({
      method: 'GET',
      path: backupPath(ref, backupId),
      query: { environment: ref.environmentId },
    });
    return result.data;
  }

  /**
   * `POST …/environments/{env}/backups/{backupId}/verify` — queue an isolated
   * restore of an `available` backup into a scratch database. The worker
   * records relation and RLS counts as evidence; poll {@link get} for the
   * outcome.
   */
  async verify(
    ref: EnvironmentRef,
    backupId: PortableIdentifier,
    options?: MutationOptions,
  ): Promise<{ backup_id: PortableIdentifier; verify_state: 'queued' }> {
    const result = await this.#http.send<{ backup_id: PortableIdentifier; verify_state: 'queued' }>({
      method: 'POST',
      path:
        `/v1/organizations/${encodeURIComponent(ref.organizationId)}` +
        `/projects/${encodeURIComponent(ref.projectId)}` +
        `/environments/${encodeURIComponent(ref.environmentId)}` +
        `/backups/${encodeURIComponent(backupId)}/verify`,
      body: {},
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /**
   * `POST …/projects/{project}/backups/{backupId}/restore?environment={source}`
   * — restore an `available` backup taken in `ref` into
   * `targetEnvironmentId` (same organization and project). The server answers
   * 202 with a `pending` {@link Restore}; the restore worker fills in the
   * evidence fields when it completes.
   */
  async restore(
    ref: EnvironmentRef,
    backupId: PortableIdentifier,
    targetEnvironmentId: PortableIdentifier,
    options?: MutationOptions,
  ): Promise<AcceptedRestore> {
    const result = await this.#http.send<Restore>({
      method: 'POST',
      path: `${backupPath(ref, backupId)}/restore`,
      query: { environment: ref.environmentId },
      body: { target_environment_id: targetEnvironmentId },
      idempotencyKey: resolveIdempotencyKey(options?.idempotencyKey),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return { restore: result.data, idempotencyReplayed: result.idempotencyReplayed };
  }
}

/** True when a backup can be restored (the server refuses anything else). */
export function isRestorable(backup: Backup): boolean {
  return backup.status === 'available';
}

function backupPath(ref: EnvironmentRef, backupId: PortableIdentifier): string {
  return (
    `/v1/organizations/${encodeURIComponent(ref.organizationId)}` +
    `/projects/${encodeURIComponent(ref.projectId)}` +
    `/backups/${encodeURIComponent(backupId)}`
  );
}
