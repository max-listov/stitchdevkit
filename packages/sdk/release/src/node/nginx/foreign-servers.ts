import path from 'node:path';
import type { NginxFragmentDriver } from '../route/driver.ts';
import { effectiveNginxServers } from './nginx-effective-logging.ts';

/** The files outside the node's own directory of fragments that answer for one of the names. */
export async function foreignServerFiles(input: {
  readonly driver: Pick<NginxFragmentDriver, 'canonicalFile'>;
  readonly effectiveText: string;
  readonly includeRoot: string;
  readonly domains: readonly string[];
}): Promise<string[]> {
  const onDisk = async (file: string) =>
    (await input.driver.canonicalFile?.(file)) ?? path.resolve(file);
  const owned = await onDisk(input.includeRoot);
  const files = new Set<string>();
  for (const server of effectiveNginxServers(input.effectiveText)) {
    if (!server.domains.some((domain) => input.domains.includes(domain))) continue;
    const file = await onDisk(server.file);
    const inside = path.relative(owned, file);
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside))
      files.add(file);
  }
  return [...files].sort();
}
