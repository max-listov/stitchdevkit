import { lstat, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, sha256Hex } from '../canonical-json.ts';
import { orNullWhenAbsent } from '../fs-presence.ts';
import type { GateDeclarationSource } from './default-gate.ts';
import { gateExclusion, trackedFiles } from './digests.ts';
import { CONSUMER_GATE_DECLARATION_PATH, type ConsumerGateStep } from './schemas.ts';

const DIGEST_READ_BATCH = 64;
const PACKAGE_MANIFEST_PATH = 'package.json';
const PASSPORT_PATH = '.passport.json';

export interface GateStepDigestInput {
  readonly root: string;
  readonly steps: readonly ConsumerGateStep[];
  readonly sharedInputs?: readonly string[];
  readonly excludedPaths: readonly string[];
  readonly excludedPatterns: readonly string[];
  readonly declarationSource?: GateDeclarationSource;
}

export interface GateStepDigestSnapshot {
  /** Per-step SHA-256 hex digest keyed by step name. */
  readonly digestsByName: ReadonlyMap<string, string>;
  /** Full set of non-excluded files hashed into each step's digest. */
  readonly filesByStep: ReadonlyMap<string, ReadonlySet<string>>;
  /** Non-excluded files matched by neither `sharedInputs` nor any scoped step's `inputs`. */
  readonly unclassifiedFiles: readonly string[];
}

async function digestSingleFile(root: string, file: string): Promise<string> {
  const absolute = path.join(root, file);
  const metadata = await lstat(absolute);
  if (metadata.isSymbolicLink()) {
    return canonicalDigest({ file, kind: 'symlink', target: await readlink(absolute) });
  }
  if (metadata.isFile()) {
    const contentSha = sha256Hex(await readFile(absolute));
    const executable = Boolean(metadata.mode & 0o111);
    return canonicalDigest({ file, kind: 'file', executable, contentSha });
  }
  throw new Error(`Consumer source entry is not a file or symlink: ${file}`);
}

async function digestAllFiles(
  root: string,
  files: readonly string[],
): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  for (let offset = 0; offset < files.length; offset += DIGEST_READ_BATCH) {
    const slice = files.slice(offset, offset + DIGEST_READ_BATCH);
    const settled = await Promise.allSettled(
      slice.map(async (file) => ({
        file,
        digest: await digestSingleFile(root, file),
      })),
    );
    for (const outcome of settled) {
      if (outcome.status === 'rejected') throw outcome.reason;
      digests.set(outcome.value.file, outcome.value.digest);
    }
  }
  return digests;
}

/**
 * Compute fail-closed per-step digests for a `steps`-based `.devkit/gate.json` declaration.
 *
 * Whole-tree steps (omitting `inputs`) hash every non-excluded file and never claim files out of
 * `unclassifiedFiles`. Scoped steps hash their own spec, matched `inputs`, `sharedInputs`,
 * `.devkit/gate.json` and all `unclassifiedFiles`. Every regular file entry includes its
 * executable bit (`metadata.mode & 0o111`).
 */
export async function computeGateStepDigests(
  input: GateStepDigestInput,
): Promise<GateStepDigestSnapshot> {
  const excluded = gateExclusion({
    excludedPaths: input.excludedPaths,
    excludedPatterns: input.excludedPatterns,
  });
  const files = (await trackedFiles(input.root)).filter((file) => !excluded(file));
  const fileDigests = await digestAllFiles(input.root, files);
  const declarationSource = input.declarationSource ?? 'declared';
  const declarationFiles: string[] = [];
  if (declarationSource === 'declared') {
    declarationFiles.push(CONSUMER_GATE_DECLARATION_PATH);
    if (!fileDigests.has(CONSUMER_GATE_DECLARATION_PATH)) {
      fileDigests.set(
        CONSUMER_GATE_DECLARATION_PATH,
        await digestSingleFile(input.root, CONSUMER_GATE_DECLARATION_PATH),
      );
    }
  } else {
    declarationFiles.push(PACKAGE_MANIFEST_PATH);
    if (!fileDigests.has(PACKAGE_MANIFEST_PATH)) {
      fileDigests.set(
        PACKAGE_MANIFEST_PATH,
        await digestSingleFile(input.root, PACKAGE_MANIFEST_PATH),
      );
    }
    if (fileDigests.has(PASSPORT_PATH)) {
      declarationFiles.push(PASSPORT_PATH);
    } else {
      const passportDigest = await orNullWhenAbsent(() =>
        digestSingleFile(input.root, PASSPORT_PATH),
      );
      if (passportDigest !== null) {
        fileDigests.set(PASSPORT_PATH, passportDigest);
        declarationFiles.push(PASSPORT_PATH);
      }
    }
  }
  const declarationFileSet = new Set(declarationFiles);

  const sharedInputs = input.sharedInputs ?? [];
  const sharedGlobs = sharedInputs.map((pattern) => new Bun.Glob(pattern));
  const scopedGlobs = new Map<string, Bun.Glob[]>();
  const scopedMatches = new Map<string, string[]>();
  for (const step of input.steps) {
    if (step.inputs !== undefined) {
      scopedGlobs.set(
        step.name,
        step.inputs.map((pattern) => new Bun.Glob(pattern)),
      );
      scopedMatches.set(step.name, []);
    }
  }

  const sharedFiles: string[] = [];
  const unclassifiedFiles: string[] = [];
  for (const file of files) {
    const isShared = sharedGlobs.some((glob) => glob.match(file));
    if (isShared) sharedFiles.push(file);
    let matchedScoped = false;
    for (const [stepName, globs] of scopedGlobs) {
      if (globs.some((glob) => glob.match(file))) {
        scopedMatches.get(stepName)?.push(file);
        matchedScoped = true;
      }
    }
    if (!isShared && !matchedScoped && !declarationFileSet.has(file)) {
      unclassifiedFiles.push(file);
    }
  }

  const digestsByName = new Map<string, string>();
  const filesByStep = new Map<string, ReadonlySet<string>>();
  for (const step of input.steps) {
    if (step.inputs === undefined) {
      const selected = new Set<string>(files);
      for (const file of declarationFiles) selected.add(file);
      const sorted = [...selected].sort();
      digestsByName.set(
        step.name,
        canonicalDigest({
          schemaVersion: 1,
          kind: 'whole-tree',
          name: step.name,
          command: step.command,
          excludedPaths: [...input.excludedPatterns],
          files: sorted.map((file) => ({ file, digest: fileDigests.get(file) })),
        }),
      );
      filesByStep.set(step.name, selected);
      continue;
    }

    const selected = new Set<string>([
      ...declarationFiles,
      ...sharedFiles,
      ...unclassifiedFiles,
      ...(scopedMatches.get(step.name) ?? []),
    ]);
    const sorted = [...selected].sort();
    digestsByName.set(
      step.name,
      canonicalDigest({
        schemaVersion: 1,
        kind: 'scoped',
        name: step.name,
        command: step.command,
        inputs: [...step.inputs],
        sharedInputs: [...sharedInputs],
        excludedPaths: [...input.excludedPatterns],
        files: sorted.map((file) => ({ file, digest: fileDigests.get(file) })),
      }),
    );
    filesByStep.set(step.name, selected);
  }

  return { digestsByName, filesByStep, unclassifiedFiles };
}

/** Whether two per-step digest maps contain the exact same step names and digests. */
export function stepDigestsEqual(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [name, digest] of left) {
    if (right.get(name) !== digest) return false;
  }
  return true;
}
