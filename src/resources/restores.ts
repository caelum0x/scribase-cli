import type { HttpTransport } from '../client.js';
import { BackupsResource } from './backups.js';
import type { AcceptedRestore, Restore } from './backups.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef, MutationOptions } from './environments.js';
import type { PortableIdentifier } from '../types.gen.js';

export type { Restore, RestoreStatus, AcceptedRestore } from './backups.js';

/** Body of {@link RestoresResource.start}. */
export interface RestoreRequest {
  /** The `available` backup to restore, taken in the source environment. */
  backupId: PortableIdentifier;
  /**
   * The environment the backup lands in (same organization and project). A
   * restore never overwrites its source in place; restore into a fresh preview
   * to prove a backup, and into production only with human approval.
   */
  targetEnvironmentId: PortableIdentifier;
}

/** The evidence a finished restore carries, when the worker has produced it. */
export interface RestoreEvidence {
  relationCount: number;
  rlsRelationCount: number;
  evidenceSha256: string;
  restoredAtEpochSeconds: number;
}

/**
 * Verified restore — the restore half of the backup contract. This is a
 * restore-shaped convenience over
 * `POST …/projects/{project}/backups/{backup}/restore?environment={source}`
 * (the same call as {@link BackupsResource.restore}), so callers can think in
 * "restore X into Y" terms.
 */
export class RestoresResource {
  readonly #http: HttpTransport;
  readonly #backups: BackupsResource;

  constructor(http: HttpTransport) {
    this.#http = http;
    this.#backups = new BackupsResource(http);
  }

  /**
   * `GET …/environments/{env}/restores` — every restore whose target is `target`,
   * newest first (up to 200).
   */
  async list(target: EnvironmentRef): Promise<Restore[]> {
    const result = await this.#http.send<{ items: Restore[] }>({
      method: 'GET',
      path: `${environmentPath(target)}/restores`,
    });
    return result.data.items;
  }

  /**
   * `GET …/environments/{env}/restores/{restoreId}` — one restore into `target`.
   * Poll this until `status` leaves `pending`, then read {@link restoreEvidence}.
   */
  async get(target: EnvironmentRef, restoreId: PortableIdentifier): Promise<Restore> {
    const result = await this.#http.send<Restore>({
      method: 'GET',
      path: `${environmentPath(target)}/restores/${encodeURIComponent(restoreId)}`,
    });
    return result.data;
  }

  /**
   * Poll {@link get} until the restore is no longer `pending`, then resolve with
   * the final record. Rejects when `timeoutMs` elapses first.
   */
  async waitForCompletion(
    target: EnvironmentRef,
    restoreId: PortableIdentifier,
    options: { intervalMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Restore> {
    const interval = options.intervalMs ?? 2000;
    const deadline = Date.now() + (options.timeoutMs ?? 30 * 60 * 1000);
    for (;;) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error('restore wait aborted');
      }
      const restore = await this.get(target, restoreId);
      if (restore.status !== 'pending') {
        return restore;
      }
      if (Date.now() + interval > deadline) {
        throw new Error(`restore ${restoreId} did not finish before the timeout`);
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }

  /**
   * Request a restore of `request.backupId` (taken in `source`) into
   * `request.targetEnvironmentId`. Resolves with the accepted, `pending`
   * {@link Restore}.
   */
  async start(
    source: EnvironmentRef,
    request: RestoreRequest,
    options?: MutationOptions,
  ): Promise<AcceptedRestore> {
    return this.#backups.restore(
      source,
      request.backupId,
      request.targetEnvironmentId,
      options,
    );
  }
}

/**
 * The restore's proof, or `null` while it is still pending or when it failed.
 * A restore counts as proven only when it reached `restored` with every
 * evidence field present — the same contract the control plane enforces before
 * it will mark a record `restored`.
 */
export function restoreEvidence(restore: Restore): RestoreEvidence | null {
  if (
    restore.status !== 'restored' ||
    restore.relation_count === undefined ||
    restore.rls_relation_count === undefined ||
    restore.evidence_sha256 === undefined ||
    restore.restored_at_epoch_seconds === undefined
  ) {
    return null;
  }
  return {
    relationCount: restore.relation_count,
    rlsRelationCount: restore.rls_relation_count,
    evidenceSha256: restore.evidence_sha256,
    restoredAtEpochSeconds: restore.restored_at_epoch_seconds,
  };
}
