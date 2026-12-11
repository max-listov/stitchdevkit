/**
 * Complete three-column loaded-job inventory from `launchctl print <domain>` (`services = { ... }`).
 * Individual job parsing (`parseLaunchctlPrint`) and transitional startup state predicates
 * (`isLaunchdStartingState`) live in `stitchkit/service-host`.
 */
export function parseLaunchdDomainServices(output: string): Array<{
  pid: string;
  exit: string;
  label: string;
}> | null {
  const blocks = [
    ...output.matchAll(/^[\t ]*services = \{[\t ]*$([\s\S]*?)^[\t ]*\}[\t ]*$/gm),
  ];
  if (blocks.length !== 1) return null;
  const block = blocks[0]?.[1];
  if (block === undefined) return null;
  const services = [];
  for (const line of block.split('\n')) {
    if (!line.trim()) continue;
    const columns = line.trim().split(/\s+/);
    const [pid, exit, label] = columns;
    if (columns.length !== 3 || !pid || !exit || !label) return null;
    services.push({ pid, exit, label });
  }
  return services;
}
