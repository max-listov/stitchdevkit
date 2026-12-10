import path from 'node:path';
import { workspaceManifestFiles } from '../../src/consumer-install-roots.ts';
import { gitQuery } from './git-query.ts';

const LISTED_FILES_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const SUGGESTIONS_SHOWN = 3;

/** Whether `candidate` is real under `root`: in its tree, or in the history of its repository. */
export type PathPresence = (root: string, candidate: string) => Promise<boolean>;

/**
 * Where a cited path that is not real from the repository root is, in a Bun or npm workspace.
 *
 * A task written inside one package cites its files from that package's root
 * (`test/x.test.ts` for `packages/sdk/test/x.test.ts`), and the habit is right as long as one
 * package answers it. `package` is that one; `ambiguous` names every package that answers, so the
 * record is written with the full path; `absent` names the tracked files that end with the path,
 * the full paths a reader most likely meant.
 */
export type PackagePathResolution =
  | { status: 'package'; path: string }
  | { status: 'ambiguous'; paths: string[] }
  | { status: 'absent'; suggestions: string[] };

export interface WorkspacePathResolver {
  resolve(candidate: string): Promise<PackagePathResolution>;
}

/**
 * Every workspace package of `root`, relative to it, as the package reads `workspaces` everywhere
 * (`workspaceManifestFiles`, exclusions included).
 */
async function workspacePackages(root: string): Promise<string[]> {
  try {
    return (await workspaceManifestFiles(root))
      .map((file) => path.relative(root, path.dirname(file)).replaceAll('\\', '/'))
      .sort();
  } catch {
    // tolerates: a manifest that cannot be read names no package; the cited path is then refused as it is written.
    return [];
  }
}

/**
 * Resolves cited paths against the workspace packages of `root`, reading the packages and the
 * tracked files once for the resolver's lifetime: one inspection of a backlog, not a process.
 */
export function workspacePathResolver(
  root: string,
  present: PathPresence,
): WorkspacePathResolver {
  let packages: Promise<string[]> | undefined;
  let listed: Promise<string[]> | undefined;
  const trackedFiles = async () => {
    const output = await gitQuery(
      root,
      ['ls-files', '-z', '--cached'],
      LISTED_FILES_MAX_OUTPUT_BYTES,
    );
    return output === null
      ? []
      : new TextDecoder().decode(output).split('\0').filter(Boolean);
  };
  return {
    async resolve(candidate) {
      packages ??= workspacePackages(path.resolve(root));
      const answering: string[] = [];
      for (const pkg of await packages) {
        const full = `${pkg}/${candidate}`;
        if (await present(root, full)) answering.push(full);
      }
      const [only] = answering;
      if (answering.length === 1 && only !== undefined)
        return { status: 'package', path: only };
      if (answering.length > 1) return { status: 'ambiguous', paths: answering };
      listed ??= trackedFiles();
      const suggestions = (await listed)
        .filter((file) => file.endsWith(`/${candidate}`))
        .sort((left, right) => left.length - right.length || left.localeCompare(right))
        .slice(0, SUGGESTIONS_SHOWN);
      return { status: 'absent', suggestions };
    },
  };
}

/** What a refusal adds so the record can be written with the full path at once. */
export function describeUnresolvedPath(resolution: PackagePathResolution): string {
  if (resolution.status === 'ambiguous')
    return `; more than one workspace package holds it (${resolution.paths.map((file) => `\`${file}\``).join(', ')}), so cite the full path`;
  if (resolution.status === 'absent' && resolution.suggestions.length > 0)
    return `; the full path is likely ${resolution.suggestions.map((file) => `\`${file}\``).join(' or ')}`;
  return '';
}
