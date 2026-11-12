/**
 * Command aliases of the `scribase` npm binary (Wave P PS2.0, hand-off P-Y4).
 *
 * `npx scribase deploy [...]` is `npx scribase add deploy [...]`: the Railyard
 * deploy slot, which links on first use and then deploys this folder.
 */

/** The argv the CLI runs for `argv`, with an alias expanded. */
export function expandAlias(argv: readonly string[]): string[] {
  const [command, ...rest] = argv;
  if (command === 'deploy') return ['add', 'deploy', ...rest];
  return [...argv];
}
