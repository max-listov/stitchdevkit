import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { CodedError } from '../../src/coded-error.ts';
import { readDirentsOrEmpty, statOrNull } from '../../src/fs-presence.ts';
import { errnoCodeOf } from '../../src/os-errno.ts';
import { ownerFilePath } from './document-stamp-zone.ts';
import { readPassportForCatalog } from './passport.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import { PASSPORT_FILE, type Passport } from './passport-schema.ts';

/** Canonical relative path of a private-names dictionary inside a paired `own-private` workspace. */
const PAIRED_PRIVATE_NAMES_DEFAULT_PATH = '.devkit/private-names.txt';

export type PrivateNamesSourceKind =
  'cli' | 'env' | 'paired-workspace' | 'machine-config';

export interface PrivateNamesSource {
  readonly kind: PrivateNamesSourceKind;
  readonly filePath: string;
}

/**
 * Machine-level owner private-names dictionary path (`$XDG_CONFIG_HOME/devkit/private-names.txt`,
 * falling back to `$HOME/.config/devkit/private-names.txt`), or `null` when no absolute home
 * directory is present in the environment.
 */
function machinePrivateNamesPath(
  environment: Readonly<Record<string, string | undefined>> | null | undefined,
): string | null {
  const ownerFile = ownerFilePath(environment ?? null);
  return ownerFile === null
    ? null
    : path.join(path.dirname(ownerFile), 'private-names.txt');
}

async function resolveSafeWithinWorkspace(
  workspaceDir: string,
  relativePath: string,
): Promise<string> {
  const realWorkspace = await realpath(workspaceDir);
  const candidate = path.resolve(realWorkspace, relativePath);
  if (!candidate.startsWith(`${realWorkspace}${path.sep}`)) {
    throw new CodedError(
      'owner-leaks-invalid-private-names',
      `owner-leaks-invalid-private-names: rules.privateNames "${relativePath}" escapes paired workspace`,
    );
  }
  return candidate;
}

/** Whether the account may not look: the folder belongs to somebody else, which says nothing of this repository. */
const isClosed = (error: unknown): boolean =>
  ['EACCES', 'EPERM'].includes(errnoCodeOf(error) ?? '');

async function findPairedPrivateNamesSource(input: {
  root: string;
  passport: Passport;
  onClosedNeighbour?: () => void;
}): Promise<PrivateNamesSource | null> {
  if (declaredRepositoryPolicy(input.passport) === 'own-private') return null;
  const realRoot = await realpath(path.resolve(input.root));
  const parentDir = path.dirname(realRoot);
  if (parentDir === realRoot) return null;

  const entries = (await readDirentsOrEmpty(parentDir)).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const candidateDir = path.join(parentDir, entry.name);
    let realCandidate: string;
    try {
      realCandidate = await realpath(candidateDir);
    } catch {
      // tolerates: unrelated sibling directory may disappear or be unreadable during scan.
      continue;
    }
    if (realCandidate === realRoot) continue;
    const passportStat = await statOrNull(path.join(realCandidate, PASSPORT_FILE)).catch(
      (error: unknown) => {
        if (!isClosed(error)) throw error;
        input.onClosedNeighbour?.();
        return null;
      },
    );
    if (passportStat === null || !passportStat.isFile()) continue;

    let neighbor: Passport | null;
    try {
      neighbor = await readPassportForCatalog(realCandidate);
    } catch (error) {
      // tolerates: unrelated sibling directory may carry a passport for another DevKit version.
      if (isClosed(error)) input.onClosedNeighbour?.();
      continue;
    }
    if (
      neighbor === null ||
      declaredRepositoryPolicy(neighbor) !== 'own-private' ||
      neighbor.source?.repositoryId !== input.passport.identity.repositoryId
    ) {
      continue;
    }

    const declaredPath = neighbor.rules?.privateNames;
    if (declaredPath !== undefined) {
      return {
        kind: 'paired-workspace',
        filePath: await resolveSafeWithinWorkspace(realCandidate, declaredPath),
      };
    }

    const defaultPath = path.join(realCandidate, PAIRED_PRIVATE_NAMES_DEFAULT_PATH);
    const defaultStat = await statOrNull(defaultPath);
    if (defaultStat?.isFile()) {
      return { kind: 'paired-workspace', filePath: defaultPath };
    }
  }
  return null;
}

/**
 * Discover external private-names dictionary files for a repository without storing any private
 * terms inside public or client repositories:
 *
 * 1. Explicit `--private-names` or `DEVKIT_PRIVATE_NAMES` overrides discovery (fail-closed).
 * 2. Otherwise, for non-`own-private` repositories, merges any existing machine-level dictionary
 *    (`$XDG_CONFIG_HOME/devkit/private-names.txt` or `$HOME/.config/devkit/private-names.txt`)
 *    and paired private workspace dictionary (`rules.privateNames` or `.devkit/private-names.txt`
 *    in a sibling `own-private` checkout whose `source.repositoryId` matches this repository).
 */
export async function discoverPrivateNamesSources(input: {
  root: string;
  passport: Passport | null;
  explicitSource?: PrivateNamesSource;
  environment?: Readonly<Record<string, string | undefined>> | null;
  /** A folder beside the repository that this account may not read, so whether it is the paired one is unknown. */
  onClosedNeighbour?: () => void;
}): Promise<PrivateNamesSource[]> {
  if (input.explicitSource !== undefined) return [input.explicitSource];
  if (
    input.passport !== null &&
    declaredRepositoryPolicy(input.passport) === 'own-private'
  ) {
    return [];
  }

  const found: PrivateNamesSource[] = [];
  const seen = new Set<string>();
  const addUnique = async (source: PrivateNamesSource): Promise<void> => {
    let key: string;
    try {
      key = await realpath(source.filePath);
    } catch {
      // tolerates: missing declared file still stays in the list so loadPrivateNamesFile fails closed.
      key = path.resolve(source.filePath);
    }
    if (seen.has(key)) return;
    seen.add(key);
    found.push(source);
  };

  const machinePath = machinePrivateNamesPath(input.environment);
  if (machinePath !== null) {
    const machineStat = await statOrNull(machinePath);
    if (machineStat?.isFile()) {
      await addUnique({ kind: 'machine-config', filePath: machinePath });
    }
  }

  if (input.passport !== null) {
    const paired = await findPairedPrivateNamesSource({
      root: input.root,
      passport: input.passport,
      ...(input.onClosedNeighbour === undefined
        ? {}
        : { onClosedNeighbour: input.onClosedNeighbour }),
    });
    if (paired !== null) {
      await addUnique(paired);
    }
  }

  return found;
}

const SOURCE_LABELS: Readonly<Record<PrivateNamesSourceKind, string>> = {
  cli: '--private-names',
  env: 'DEVKIT_PRIVATE_NAMES',
  'paired-workspace': 'paired workspace',
  'machine-config': 'machine config',
};

/** Neutral human-readable summary of dictionary source kinds (never discloses paths or terms). */
export function describePrivateNamesSources(
  sources: readonly PrivateNamesSource[],
): string {
  return [...new Set(sources.map((source) => SOURCE_LABELS[source.kind]))].join(' + ');
}
