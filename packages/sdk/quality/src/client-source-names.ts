import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CodedError } from '../../src/coded-error.ts';
import {
  isMissing,
  lstatOrNull,
  readDirentsOrEmpty,
  statOrNull,
} from '../../src/fs-presence.ts';
import { resolveThroughExistingAncestor } from '../../src/path-ancestor.ts';
import { gitQuery } from './git-query.ts';
import { readPassport } from './passport.ts';
import { declaredLayout } from './passport-content.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import {
  originUrls,
  repositoryIdFromRemote,
} from './passport-repository-verification.ts';
import {
  DATED_MARKDOWN_NAME,
  findPrivateNameHitsInText,
  privateRepositoryKeys,
} from './private-name-matching.ts';
import { RepositoryIdSchema } from './repository-content-contract.ts';
import { resolveBacklogRoots, resolveDocumentationRoots } from './repository-layout.ts';

const GIT_LS_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_TEXT_FILE_BYTES = 8 * 1024 * 1024;
const WALK_SKIP_DIRECTORIES = new Set(['.git', 'node_modules']);

export const ClientSourceNameFindingKindSchema = z.enum([
  'repository-key',
  'repo-path',
  'document-name',
]);
export type ClientSourceNameFindingKind = z.infer<
  typeof ClientSourceNameFindingKindSchema
>;

export const ClientSourceNameFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  kind: ClientSourceNameFindingKindSchema,
  match: z.string().min(1),
});
export type ClientSourceNameFinding = z.infer<typeof ClientSourceNameFindingSchema>;

export const DerivedPrivateNamesSchema = z.strictObject({
  privateRepositoryId: RepositoryIdSchema,
  sourceRepositoryId: RepositoryIdSchema,
  repoName: z.string().min(1),
  privateKeys: z.array(z.string().min(1)),
  topLevelEntries: z.array(z.string().min(1)),
  datedDocuments: z.array(z.string().min(1)),
});
export type DerivedPrivateNames = z.infer<typeof DerivedPrivateNamesSchema>;

export const ClientSourceNamesReportSchema = z.strictObject({
  schema: z.literal('client-source-names/v1'),
  status: z.enum(['clean', 'violations']),
  privateRepositoryId: RepositoryIdSchema.optional(),
  sourceRepositoryId: RepositoryIdSchema,
  checkedFiles: z.number().int().nonnegative(),
  derivedCounts: z.strictObject({
    privateKeys: z.number().int().nonnegative(),
    topLevelPaths: z.number().int().nonnegative(),
    datedDocuments: z.number().int().nonnegative(),
  }),
  findings: z.array(ClientSourceNameFindingSchema),
});
export type ClientSourceNamesReport = z.infer<typeof ClientSourceNamesReportSchema>;

function decodeNullSeparated(bytes: Uint8Array): string[] {
  return new TextDecoder('utf-8')
    .decode(bytes)
    .split('\0')
    .filter((entry) => entry.length > 0);
}

function repoBasename(repositoryId: string): string {
  const parts = repositoryId.split('/');
  const last = parts[parts.length - 1] ?? '';
  if (last.length === 0) {
    throw new CodedError(
      'client-source-invalid-repository-id',
      `client-source-invalid-repository-id: repositoryId ${repositoryId} has no repository name segment`,
    );
  }
  return last;
}

async function collectDatedDocumentsUnder(
  root: string,
  directory: string,
  target: Set<string>,
): Promise<void> {
  const absolute = path.join(root, directory);
  const info = await lstatOrNull(absolute);
  if (info === null || !info.isDirectory() || info.isSymbolicLink()) return;
  for (const entry of await readDirentsOrEmpty(absolute)) {
    if (entry.isSymbolicLink()) continue;
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectDatedDocumentsUnder(root, relative, target);
    } else if (entry.isFile() && DATED_MARKDOWN_NAME.test(entry.name)) {
      target.add(entry.name);
    }
  }
}

async function listTopLevelEntries(privateRoot: string): Promise<string[]> {
  const gitListed = await gitQuery(
    privateRoot,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    GIT_LS_MAX_OUTPUT_BYTES,
  );
  if (gitListed !== null) {
    const entries = new Set<string>();
    for (const file of decodeNullSeparated(gitListed)) {
      const top = file.split('/')[0];
      if (top !== undefined && top.length > 0 && !WALK_SKIP_DIRECTORIES.has(top)) {
        entries.add(top);
      }
    }
    return [...entries].sort();
  }
  const entries = new Set<string>();
  for (const entry of await readDirentsOrEmpty(privateRoot)) {
    if (entry.isSymbolicLink() || WALK_SKIP_DIRECTORIES.has(entry.name)) continue;
    entries.add(entry.name);
  }
  return [...entries].sort();
}

/**
 * Derive private repository keys, `<repo>/<top>` repository paths, and dated private document names
 * strictly from the private workspace's `.passport.json` and tree.
 */
export async function derivePrivateSourceNames(input: {
  privateRoot: string;
  extraPrivateKeys?: readonly string[];
}): Promise<DerivedPrivateNames> {
  const privateRoot = await realpath(path.resolve(input.privateRoot));
  const declaration = await readPassport(privateRoot);
  if (declaration === null) {
    throw new CodedError(
      'client-source-passport-missing',
      `client-source-passport-missing: no .passport.json found in private repository ${privateRoot}`,
    );
  }
  const effectivePolicy = declaredRepositoryPolicy(declaration);
  if (effectivePolicy !== 'own-private' || declaration.source === undefined) {
    throw new CodedError(
      'client-source-private-workspace-required',
      `client-source-private-workspace-required: ${declaration.identity.repositoryId} must be a private workspace with a declared source block`,
    );
  }

  const keys = new Set(
    privateRepositoryKeys({
      participantPolicy: effectivePolicy,
      repositoryKey: declaration.identity.repositoryId,
      pairedRepos: declaration.pairedRepos,
    }),
  );
  for (const rawKey of input.extraPrivateKeys ?? []) {
    const parsedKey = RepositoryIdSchema.safeParse(rawKey);
    if (
      !parsedKey.success ||
      !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(parsedKey.data)
    ) {
      throw new CodedError(
        'client-source-invalid-private-key',
        `client-source-invalid-private-key: invalid private repository key "${rawKey}" (expected owner/repo)`,
      );
    }
    keys.add(parsedKey.data);
  }

  const topLevelEntries = await listTopLevelEntries(privateRoot);
  const layout = declaredLayout(declaration);
  const docRoots = (
    await resolveDocumentationRoots(privateRoot, layout.documentationRoots)
  ).roots;
  const backlogRoots = (await resolveBacklogRoots(privateRoot, layout.backlogRoots))
    .roots;
  const datedSet = new Set<string>();
  for (const rootDir of new Set([...docRoots, ...backlogRoots])) {
    await collectDatedDocumentsUnder(privateRoot, rootDir, datedSet);
  }

  return DerivedPrivateNamesSchema.parse({
    privateRepositoryId: declaration.identity.repositoryId,
    sourceRepositoryId: declaration.source.repositoryId,
    repoName: repoBasename(declaration.identity.repositoryId),
    privateKeys: [...keys].sort(),
    topLevelEntries,
    datedDocuments: [...datedSet].sort(),
  });
}

async function readOriginRepositoryIds(root: string): Promise<string[] | null> {
  const remotes = await originUrls(root);
  if (remotes === null) return null;
  return remotes
    .map((remote) => repositoryIdFromRemote(remote.trim()))
    .filter((id): id is string => id !== null);
}

/**
 * Locate and validate the paired client source checkout for a private workspace.
 *
 * Explicit `sourceRoot` verifies `.passport.json` and `.git` `origin` when present while allowing
 * a plain non-git copy of the client tree; auto-discovery checks sibling `../<sourceRepoName>`
 * and requires passport or origin proof. Self-scanning `privateRoot` (or any path inside it) is
 * always refused.
 */
export async function findPairedSourceCheckout(input: {
  privateRoot: string;
  sourceRepositoryId: string;
  sourceRoot?: string;
}): Promise<string> {
  const realPrivate = await realpath(path.resolve(input.privateRoot));
  const candidate =
    input.sourceRoot !== undefined
      ? path.resolve(input.sourceRoot)
      : path.resolve(realPrivate, '..', repoBasename(input.sourceRepositoryId));
  const info = await lstatOrNull(candidate);
  if (info === null) {
    throw new CodedError(
      'client-source-checkout-not-found',
      `client-source-checkout-not-found: paired source checkout for ${input.sourceRepositoryId} was not found at ${candidate}; pass --source <path>`,
    );
  }
  const realSource = await realpath(candidate);
  const realStat = await statOrNull(realSource);
  if (realStat === null || !realStat.isDirectory()) {
    throw new CodedError(
      'client-source-checkout-not-found',
      `client-source-checkout-not-found: source checkout ${realSource} is not a directory`,
    );
  }
  if (realSource === realPrivate || realSource.startsWith(`${realPrivate}${path.sep}`)) {
    throw new CodedError(
      'client-source-self-scan-refused',
      `client-source-self-scan-refused: source checkout ${realSource} resolves inside the private repository ${realPrivate}`,
    );
  }
  const sourcePassport = await readPassport(realSource);
  if (
    sourcePassport !== null &&
    sourcePassport.identity.repositoryId !== input.sourceRepositoryId
  ) {
    throw new CodedError(
      'client-source-identity-mismatch',
      `client-source-identity-mismatch: source checkout ${realSource} declares ${sourcePassport.identity.repositoryId}, expected ${input.sourceRepositoryId}`,
    );
  }
  const origins = await readOriginRepositoryIds(realSource);
  const expectedOriginId =
    sourcePassport?.identity.originRepositoryId ?? input.sourceRepositoryId;
  const originMatches = origins?.includes(expectedOriginId) === true;
  if (origins !== null && origins.length > 0 && !originMatches) {
    throw new CodedError(
      'client-source-identity-mismatch',
      `client-source-identity-mismatch: source checkout ${realSource} origin (${origins.join(', ')}) does not match ${expectedOriginId}`,
    );
  }
  if (input.sourceRoot === undefined && sourcePassport === null && !originMatches) {
    throw new CodedError(
      'client-source-checkout-unverified',
      `client-source-checkout-unverified: sibling directory ${realSource} has neither matching .passport.json nor matching git origin for ${input.sourceRepositoryId}; pass --source <path> explicitly`,
    );
  }
  return realSource;
}

async function walkPlainClientTree(
  clientRoot: string,
  relative: string,
  out: string[],
): Promise<string[]> {
  const current = relative === '' ? clientRoot : path.join(clientRoot, relative);
  for (const entry of await readDirentsOrEmpty(current)) {
    if (entry.isSymbolicLink() || WALK_SKIP_DIRECTORIES.has(entry.name)) continue;
    const next = relative === '' ? entry.name : path.posix.join(relative, entry.name);
    if (entry.isDirectory()) {
      await walkPlainClientTree(clientRoot, next, out);
    } else if (entry.isFile()) {
      out.push(next);
    }
  }
  return out;
}

async function resolveExplicitClientPaths(
  realClient: string,
  paths: readonly string[],
): Promise<string[]> {
  const prefix = `${realClient}${path.sep}`;
  const normalized: string[] = [];
  for (const raw of paths) {
    if (raw.length === 0 || path.isAbsolute(raw) || raw.includes('\0')) {
      throw new CodedError(
        'client-source-invalid-path',
        `client-source-invalid-path: client path must be relative to the source checkout: "${raw}"`,
      );
    }
    const candidate = path.resolve(realClient, raw);
    const resolved = await resolveThroughExistingAncestor(candidate, {
      onBrokenSymlink: (symlinkPath, cause) =>
        new CodedError(
          'client-source-path-not-regular',
          `client-source-path-not-regular: client path "${raw}" traverses broken symlink ${symlinkPath}`,
          { cause },
        ),
    });
    if (!resolved.startsWith(prefix)) {
      throw new CodedError(
        'client-source-path-escape',
        `client-source-path-escape: client path "${raw}" escapes source checkout ${realClient}`,
      );
    }
    const info = await lstatOrNull(candidate);
    if (info === null) {
      throw new CodedError(
        'client-source-path-missing',
        `client-source-path-missing: client path "${raw}" does not exist in ${realClient}`,
      );
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new CodedError(
        'client-source-path-not-regular',
        `client-source-path-not-regular: client path "${raw}" must be a regular file`,
      );
    }
    normalized.push(path.relative(realClient, resolved).split(path.sep).join('/'));
  }
  return [...new Set(normalized)].sort();
}

async function readTextIfNotBinary(
  absolutePath: string,
  relativePath: string,
): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return info.isFile() ? '' : null;
    const probeLen = Math.min(BINARY_SNIFF_BYTES, info.size);
    const probe = Buffer.allocUnsafe(probeLen);
    const first = await handle.read(probe, 0, probeLen, 0);
    if (probe.subarray(0, first.bytesRead).includes(0)) return null;
    if (info.size > MAX_TEXT_FILE_BYTES) {
      throw new CodedError(
        'client-source-file-too-large',
        `client-source-file-too-large: ${relativePath} is ${info.size} bytes (exceeds ${MAX_TEXT_FILE_BYTES}-byte text scan limit)`,
      );
    }
    if (first.bytesRead >= info.size) {
      return probe.subarray(0, first.bytesRead).toString('utf8');
    }
    const rest = Buffer.allocUnsafe(info.size);
    probe.copy(rest, 0, 0, first.bytesRead);
    let offset = first.bytesRead;
    while (offset < info.size) {
      const read = await handle.read(rest, offset, info.size - offset, offset);
      if (read.bytesRead === 0) break;
      if (rest.subarray(offset, offset + read.bytesRead).includes(0)) return null;
      offset += read.bytesRead;
    }
    return rest.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Inspect a paired client source checkout (or an explicit list of client-relative paths) for
 * references to private repository keys, `<repo>/<top>` paths, and dated private documents.
 */
export async function inspectClientSourceNames(input: {
  privateRoot: string;
  sourceRoot?: string;
  paths?: readonly string[];
  extraPrivateKeys?: readonly string[];
}): Promise<ClientSourceNamesReport> {
  const derived = await derivePrivateSourceNames({
    privateRoot: input.privateRoot,
    extraPrivateKeys: input.extraPrivateKeys,
  });
  const realClient = await findPairedSourceCheckout({
    privateRoot: input.privateRoot,
    sourceRepositoryId: derived.sourceRepositoryId,
    sourceRoot: input.sourceRoot,
  });

  let files: string[];
  if (input.paths !== undefined) {
    files =
      input.paths.length === 0
        ? []
        : await resolveExplicitClientPaths(realClient, input.paths);
  } else {
    const gitFiles = await gitQuery(
      realClient,
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      GIT_LS_MAX_OUTPUT_BYTES,
    );
    if (gitFiles !== null) {
      const candidateFiles: string[] = [];
      for (const rel of decodeNullSeparated(gitFiles)) {
        const info = await lstatOrNull(path.join(realClient, rel));
        if (info === null || info.isSymbolicLink() || !info.isFile()) continue;
        candidateFiles.push(rel);
      }
      files = candidateFiles.sort();
    } else {
      files = (await walkPlainClientTree(realClient, '', [])).sort();
    }
  }

  const findings: ClientSourceNameFinding[] = [];
  let checkedFiles = 0;
  for (const rel of files) {
    const text = await readTextIfNotBinary(path.join(realClient, rel), rel);
    if (text === null) continue;
    checkedFiles += 1;
    findings.push(...findPrivateNameHitsInText(rel, text, derived));
  }

  const status = findings.length === 0 ? 'clean' : 'violations';
  return ClientSourceNamesReportSchema.parse({
    schema: 'client-source-names/v1',
    status,
    ...(status === 'violations'
      ? { privateRepositoryId: derived.privateRepositoryId }
      : {}),
    sourceRepositoryId: derived.sourceRepositoryId,
    checkedFiles,
    derivedCounts: {
      privateKeys: derived.privateKeys.length,
      topLevelPaths: derived.topLevelEntries.length,
      datedDocuments: derived.datedDocuments.length,
    },
    findings,
  });
}
