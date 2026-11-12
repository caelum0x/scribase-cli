import type { HttpTransport } from '../client.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';

/** Response of {@link StorageResource.listBuckets}. */
export interface BucketList {
  /**
   * The environment's Storage buckets, opaque Storage bucket records. Empty when
   * Storage is unreachable or has no buckets yet.
   */
  buckets: unknown[];
  /** Present only when the list was degraded to empty; explains why. */
  notes?: string;
}

/** Response of {@link StorageResource.listObjects}. */
export interface ObjectList {
  /** The bucket the objects were listed from. */
  bucket: string;
  /**
   * The bucket's objects, opaque Storage object records. Empty when Storage is
   * unreachable or the bucket has no objects under the prefix.
   */
  objects: unknown[];
  /** Present only when the list was degraded to empty; explains why. */
  notes?: string;
}

/** Optional paging controls for {@link StorageResource.listObjects}. */
export interface ListObjectsOptions {
  /** Restrict the listing to object keys under this prefix. */
  prefix?: string;
  /** Cap the number of objects returned. The service bounds this server-side. */
  limit?: number;
}

/**
 * Storage — the read-only Storage surface for an environment. Lists the
 * environment's buckets and the objects in one bucket via the control plane's
 * server-side proxy to the per-env Storage admin API. Both reads degrade softly:
 * an undeployed or unreachable Storage service yields an empty list plus a
 * `notes` string explaining the empty state.
 */
export class StorageResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/storage/buckets` — the environment's buckets. */
  async listBuckets(ref: EnvironmentRef): Promise<BucketList> {
    const result = await this.#http.send<BucketList>({
      method: 'GET',
      path: `${environmentPath(ref)}/storage/buckets`,
    });
    return result.data;
  }

  /**
   * `GET …/environments/{env}/storage/buckets/{bucket}/objects` — the objects in
   * one bucket, optionally filtered by `prefix` and capped by `limit`.
   */
  async listObjects(
    ref: EnvironmentRef,
    bucket: string,
    options?: ListObjectsOptions,
  ): Promise<ObjectList> {
    const result = await this.#http.send<ObjectList>({
      method: 'GET',
      path: `${environmentPath(ref)}/storage/buckets/${encodeURIComponent(bucket)}/objects`,
      query: {
        ...(options?.prefix !== undefined ? { prefix: options.prefix } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      },
    });
    return result.data;
  }
}
