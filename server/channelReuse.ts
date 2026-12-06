export interface LinkedChannelIdentity {
  channel_id: number;
  title: string;
}

export type LinkedChannelChoice<T extends LinkedChannelIdentity> =
  | { kind: 'none' }
  | { kind: 'reuse'; channel: T }
  | { kind: 'ambiguous'; matches: T[] };

/**
 * Chooses only an explicitly linked channel. Exact-title duplicates are treated
 * as ambiguous instead of guessing, because Telegram titles are not unique.
 */
export function chooseLinkedChannel<T extends LinkedChannelIdentity>(
  linkedChannels: T[],
  expectedTitle: string,
  allowUniqueRenamed = false
): LinkedChannelChoice<T> {
  const expected = expectedTitle.trim().toLowerCase();
  const exact = linkedChannels.filter(
    (channel) => channel.title.trim().toLowerCase() === expected
  );

  if (exact.length === 1) return { kind: 'reuse', channel: exact[0] };
  if (exact.length > 1) return { kind: 'ambiguous', matches: exact };
  if (allowUniqueRenamed && linkedChannels.length === 1) {
    return { kind: 'reuse', channel: linkedChannels[0] };
  }
  if (allowUniqueRenamed && linkedChannels.length > 1) {
    return { kind: 'ambiguous', matches: linkedChannels };
  }
  return { kind: 'none' };
}
