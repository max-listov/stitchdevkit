import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import { z } from 'zod';
import type { MachineProject } from '../../../quality/src/project/schema.ts';
import { readBoundedRegularFileOrNull } from '../../../src/bounded-file.ts';
import {
  discoverConsumerManifests,
  MANIFEST_MAX_BYTES,
} from '../../../src/consumer-manifest-discovery.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { PROJECTS_READ_AT_ONCE, projectsOfHistory } from './machine-projects.ts';
import type { PackageUse, PackageUses } from './package-uses-contract.ts';
import { releaseHistoryRoot } from './read.ts';

const InstalledSchema = z.object({ version: z.string().min(1).max(128) });

/** The version a directory gets, looked for as a module is: here, then in each directory above it in the checkout. */
async function installedVersion(
  directory: string,
  checkout: string,
  name: string,
): Promise<string | null> {
  for (let at = directory; ; at = path.dirname(at)) {
    const text = await readBoundedRegularFileOrNull(
      path.join(at, 'node_modules', name, 'package.json'),
      MANIFEST_MAX_BYTES,
    );
    if (text !== null)
      return InstalledSchema.safeParse(parseJsonOrNull(text)).data?.version ?? null;
    if (at === checkout || at === path.dirname(at)) return null;
  }
}

async function usesOf(
  { checkouts, project }: MachineProject,
  packages: readonly string[],
  problems: string[],
): Promise<PackageUse[]> {
  const uses: PackageUse[] = [];
  if (project === null) return uses;
  for (const { dir, repository } of checkouts) {
    try {
      const { manifests } = await discoverConsumerManifests(dir);
      for (const { file, parsed } of manifests) {
        if (parsed === null) {
          problems.push(`${file}: not a manifest that can be read`);
          continue;
        }
        const directory = path.dirname(file);
        for (const name of packages) {
          const declared =
            parsed.dependencies?.[name] ??
            parsed.devDependencies?.[name] ??
            parsed.optionalDependencies?.[name] ??
            parsed.peerDependencies?.[name];
          if (!declared) continue;
          const installed = await installedVersion(directory, dir, name);
          uses.push({
            ...{ project, repository, directory },
            ...{ package: name, declared, installed },
          });
        }
      }
    } catch (error) {
      problems.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return uses;
}

/** Which version of these packages each project of this machine asks for and which one it has. */
export async function readPackageUses(options: {
  packages: readonly string[];
  history?: string;
  project?: string;
  near?: readonly string[];
}): Promise<PackageUses> {
  const { history = releaseHistoryRoot(), near, packages, project } = options;
  const machine = await projectsOfHistory(history, near);
  if (machine.status !== 'found')
    return { uses: [], problem: `${machine.reason}: ${machine.detail}` };
  const problems: string[] = [];
  const uses = await mapConcurrently(
    machine.projects.filter((one) => project === undefined || one.project === project),
    {
      limit: PROJECTS_READ_AT_ONCE,
      run: (one) => usesOf(one, packages, problems),
    },
  );
  return {
    uses: uses.flat(),
    problem: problems.length === 0 ? null : problems.sort().join('\n'),
  };
}
