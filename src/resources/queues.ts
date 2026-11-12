import type { HttpTransport } from '../client.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';

/** Result of {@link QueuesResource.create}. */
export interface QueueCreated {
  /** True once the queue is present (creation is idempotent). */
  created: boolean;
}

/** Result of {@link QueuesResource.send}. */
export interface SentMessage {
  /** The queue-assigned message identifier. */
  msg_id: number;
}

/** A leased message returned by {@link QueuesResource.read}. */
export interface QueueMessage {
  /** The queue-assigned identifier. */
  msg_id: number;
  /** How many times the message has been read (delivery attempts). */
  read_ct: number;
  /** When the message was first enqueued, in Unix seconds. */
  enqueued_at: number;
  /** The current visibility deadline, in Unix seconds. */
  vt: number;
  /** The opaque message payload. */
  message: unknown;
}

/** Result of {@link QueuesResource.read}: the leased batch, possibly empty. */
export interface ReadMessages {
  messages: QueueMessage[];
}

/** Result of {@link QueuesResource.archive}. */
export interface ArchivedMessage {
  /** True when the message existed and was archived. */
  archived: boolean;
}

/** Result of {@link QueuesResource.delete}. */
export interface DeletedMessage {
  /** True when the message existed and was deleted. */
  deleted: boolean;
}

/** Result of {@link QueuesResource.purge}. */
export interface PurgedQueue {
  /** The number of messages removed. */
  purged: number;
}

/** Options for {@link QueuesResource.send}. */
export interface SendOptions {
  /** Delay before the message becomes visible, in seconds. */
  delaySeconds?: number;
}

/** Options for {@link QueuesResource.read}. */
export interface ReadOptions {
  /** How long each leased message stays invisible, in seconds (default 30). */
  visibilityTimeoutSeconds?: number;
  /** How many messages to lease (default 1). */
  quantity?: number;
}

/** One queue and its current depth, from {@link QueuesResource.list}. */
export interface QueueSummary {
  queue_name: string;
  /** Messages currently on the queue. */
  length: number;
  /** Present when the queue is non-empty. */
  oldest_msg_id?: number;
  newest_msg_id?: number;
}

/** Options for {@link QueuesResource.peek}. */
export interface PeekOptions {
  limit?: number;
  offset?: number;
}

/**
 * Queues — pgmq message queues under an environment. Every verb is a single
 * `POST …/queues/{queue}` whose body carries the action; the queue name is the
 * only value in the path. Message bodies are opaque JSON, sent as-is and
 * returned verbatim.
 */
export class QueuesResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/queues` — every queue with its depth. Read-only. */
  async list(ref: EnvironmentRef): Promise<QueueSummary[]> {
    const result = await this.#http.send<{ queues: QueueSummary[] }>({
      method: 'GET',
      path: `${environmentPath(ref)}/queues`,
    });
    return result.data.queues;
  }

  /**
   * `GET …/queues/{queue}/messages` — look at messages without leasing them
   * (visibility and read count are unchanged).
   */
  async peek(ref: EnvironmentRef, queue: string, options?: PeekOptions): Promise<QueueMessage[]> {
    const result = await this.#http.send<ReadMessages>({
      method: 'GET',
      path: `${environmentPath(ref)}/queues/${encodeURIComponent(queue)}/messages`,
      query: { limit: options?.limit, offset: options?.offset },
    });
    return result.data.messages;
  }

  /** `POST …/queues/{queue}` `create` — create the queue if it does not exist. */
  async create(ref: EnvironmentRef, queue: string): Promise<QueueCreated> {
    return this.#post<QueueCreated>(ref, queue, { action: 'create' });
  }

  /** `POST …/queues/{queue}` `send` — enqueue one message. */
  async send(
    ref: EnvironmentRef,
    queue: string,
    message: unknown,
    options?: SendOptions,
  ): Promise<SentMessage> {
    return this.#post<SentMessage>(ref, queue, {
      action: 'send',
      message,
      ...(options?.delaySeconds !== undefined ? { delay_seconds: options.delaySeconds } : {}),
    });
  }

  /** `POST …/queues/{queue}` `read` — lease up to `quantity` visible messages. */
  async read(ref: EnvironmentRef, queue: string, options?: ReadOptions): Promise<QueueMessage[]> {
    const result = await this.#post<ReadMessages>(ref, queue, {
      action: 'read',
      ...(options?.visibilityTimeoutSeconds !== undefined
        ? { visibility_timeout_seconds: options.visibilityTimeoutSeconds }
        : {}),
      ...(options?.quantity !== undefined ? { quantity: options.quantity } : {}),
    });
    return result.messages;
  }

  /** `POST …/queues/{queue}` `archive` — move one message to the archive table. */
  async archive(ref: EnvironmentRef, queue: string, msgId: number): Promise<ArchivedMessage> {
    return this.#post<ArchivedMessage>(ref, queue, { action: 'archive', msg_id: msgId });
  }

  /** `POST …/queues/{queue}` `delete` — delete one message outright. */
  async delete(ref: EnvironmentRef, queue: string, msgId: number): Promise<DeletedMessage> {
    return this.#post<DeletedMessage>(ref, queue, { action: 'delete', msg_id: msgId });
  }

  /** `POST …/queues/{queue}` `purge` — delete every message on the queue. */
  async purge(ref: EnvironmentRef, queue: string): Promise<PurgedQueue> {
    return this.#post<PurgedQueue>(ref, queue, { action: 'purge' });
  }

  async #post<T>(ref: EnvironmentRef, queue: string, body: Record<string, unknown>): Promise<T> {
    const result = await this.#http.send<T>({
      method: 'POST',
      path: `${environmentPath(ref)}/queues/${encodeURIComponent(queue)}`,
      body,
    });
    return result.data;
  }
}
