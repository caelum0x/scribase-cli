import type { HttpTransport } from '../client.js';
import { Paginator } from '../pagination.js';
import type {
  AuditEvent,
  ListAuditEventsResponse,
  PortableIdentifier,
} from '../types.gen.js';

export interface ListAuditEventsParams {
  /** Return events with a sequence strictly greater than this cursor. */
  after?: number;
  /** 1..200, default 50. */
  limit?: number;
}

/**
 * The organization-scoped, immutable audit log. Events carry a monotonically
 * increasing int64 `sequence` which is also the pagination cursor.
 */
export class AuditResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET /v1/organizations/{org}/audit-events` — one page, newest cursor first. */
  async list(
    organizationId: PortableIdentifier,
    params?: ListAuditEventsParams,
  ): Promise<AuditEvent[]> {
    const result = await this.#http.send<ListAuditEventsResponse>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}/audit-events`,
      query: { after: params?.after, limit: params?.limit },
    });
    return result.data.items;
  }

  /**
   * Iterate the entire audit log lazily, advancing the `after` cursor by the
   * highest `sequence` on each page. `for await (const ev of client.audit
   * .paginate(org))` streams events without buffering the whole log.
   */
  paginate(
    organizationId: PortableIdentifier,
    params?: ListAuditEventsParams,
  ): Paginator<AuditEvent, number> {
    const limit = params?.limit ?? 50;
    const start = params?.after;
    return new Paginator<AuditEvent, number>(async (cursor) => {
      const after = cursor ?? start;
      const items = await this.list(organizationId, {
        limit,
        ...(after !== undefined ? { after } : {}),
      });
      // The next cursor is the max sequence seen; the events arrive ascending
      // by sequence, but we take the max defensively rather than assume order.
      const nextCursor =
        items.length < limit
          ? undefined
          : items.reduce((max, event) => Math.max(max, event.sequence), Number.NEGATIVE_INFINITY);
      return { items, nextCursor };
    });
  }
}
