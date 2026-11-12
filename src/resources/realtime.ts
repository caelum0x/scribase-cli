import type { HttpTransport } from '../client.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';

/** One active Realtime channel and its live subscription count. */
export interface Channel {
  /** The channel's display name, e.g. `room:1`. */
  name: string;
  /** The channel's live subscription count. */
  subscriptions: number;
}

/** Response of {@link RealtimeResource.channels}. */
export interface ChannelList {
  /** The active channels. Empty when Realtime is unreachable or idle. */
  channels: Channel[];
  /** Number of active channels (the length of `channels`). */
  total_channels: number;
  /** Sum of subscriptions across all active channels. */
  total_subscriptions: number;
  /**
   * Present only when the list was degraded to empty; explains why. `null` on a
   * healthy response.
   */
  notes: string | null;
}

/**
 * Realtime — the read-only Realtime surface for an environment. Lists the
 * environment Realtime service's active channels and their subscription counts
 * via the control plane's Realtime proxy. The read degrades softly: an undeployed,
 * unreachable, or unconfigured Realtime service yields a valid empty document
 * whose `notes` field explains the empty state.
 */
export class RealtimeResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/realtime/channels` — the active channels. */
  async channels(ref: EnvironmentRef): Promise<ChannelList> {
    const result = await this.#http.send<ChannelList>({
      method: 'GET',
      path: `${environmentPath(ref)}/realtime/channels`,
    });
    return result.data;
  }
}
