/** Railyard answers carry timestamps as unix seconds or ISO strings; proofs compare seconds. */
export function toSeconds(at: string | number): number {
  return typeof at === 'number' ? at : Math.floor(Date.parse(at) / 1000);
}
