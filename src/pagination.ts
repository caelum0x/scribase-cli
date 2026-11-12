/**
 * Pagination helpers. The /v1 contract paginates two ways:
 *  - cursor pagination over an int64 sequence (`audit-events`, `after`);
 *  - bounded single-page listing (`environments`, `limit` only).
 *
 * Both are wrapped by {@link Paginator}, an `AsyncIterable` that lazily walks
 * pages so a caller can `for await` an entire log without buffering it, or ask
 * for the whole thing with {@link Paginator.all}.
 */

/** One fetched page: its items plus the cursor to fetch the next page, if any. */
export interface Page<TItem, TCursor> {
  items: TItem[];
  /** Cursor for the next page, or `undefined`/`null` when the list is exhausted. */
  nextCursor: TCursor | null | undefined;
}

/** Fetches a single page given the cursor returned by the previous one. */
export type PageFetcher<TItem, TCursor> = (
  cursor: TCursor | undefined,
) => Promise<Page<TItem, TCursor>>;

/**
 * Lazily iterates every item across pages. Safe to `break` out of early — the
 * next page is only requested when the current one is drained.
 */
export class Paginator<TItem, TCursor> implements AsyncIterable<TItem> {
  readonly #fetchPage: PageFetcher<TItem, TCursor>;
  readonly #maxItems: number | undefined;

  constructor(
    fetchPage: PageFetcher<TItem, TCursor>,
    options?: { maxItems?: number },
  ) {
    this.#fetchPage = fetchPage;
    this.#maxItems = options?.maxItems;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<TItem> {
    let cursor: TCursor | undefined;
    let yielded = 0;
    for (;;) {
      const page = await this.#fetchPage(cursor);
      for (const item of page.items) {
        yield item;
        yielded += 1;
        if (this.#maxItems !== undefined && yielded >= this.#maxItems) {
          return;
        }
      }
      if (page.nextCursor === null || page.nextCursor === undefined) {
        return;
      }
      // An empty page with a cursor would loop forever; treat it as the end.
      if (page.items.length === 0) {
        return;
      }
      cursor = page.nextCursor;
    }
  }

  /** Walk one page at a time (each yield is an array), for batch processing. */
  async *pages(): AsyncGenerator<TItem[]> {
    let cursor: TCursor | undefined;
    for (;;) {
      const page = await this.#fetchPage(cursor);
      if (page.items.length > 0) {
        yield page.items;
      }
      if (
        page.nextCursor === null ||
        page.nextCursor === undefined ||
        page.items.length === 0
      ) {
        return;
      }
      cursor = page.nextCursor;
    }
  }

  /** Materialize every item into a single array. Respects `maxItems`. */
  async all(): Promise<TItem[]> {
    const out: TItem[] = [];
    for await (const item of this) {
      out.push(item);
    }
    return out;
  }
}
