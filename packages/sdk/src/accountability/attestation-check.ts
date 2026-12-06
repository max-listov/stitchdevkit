import { runFiniteCommand } from '../command.ts';
import { classifyQualityPassportText } from '../doctor-project-checks.ts';
import {
  type GateAttestation,
  type GateSource,
  gateExperimentRefusal,
  readGateAttestation,
  recordedGateDevkitVersion,
} from '../gate-attestation.ts';
import { commitGateDigest, gateExclusion, gateInputDigest } from './digests.ts';
import { currentGateToolIdentity, excludedFromDigest } from './gate-reuse.ts';
import { loadGateDeclaration } from './inspect.ts';
import { metadataOutput } from './support.ts';

const COMMITTED_PASSPORT_MAX_BYTES = 1_048_576;
const COMMITTED_PASSPORT_TIMEOUT_MS = 30_000;

/**
 * Reads `.passport.json` from the committed `candidate` git tree at `root` (accounting for
 * subdirectory roots via `--show-prefix`), refusing symlinks, non-regular entries, and blobs above
 * the bounded passport limit so working-tree edits cannot alter the candidate's passport class.
 */
async function readCommittedPassportText(
  root: string,
  candidate: string,
): Promise<string | null> {
  const verified = await metadataOutput(
    ['git', 'rev-parse', '--verify', '-q', '--end-of-options', `${candidate}^{commit}`],
    root,
  );
  const commitSha = verified.output.trim();
  if (verified.exitCode !== 0 || !/^[0-9a-f]{40}$/u.test(commitSha)) return null;
  const prefix = await metadataOutput(['git', 'rev-parse', '--show-prefix'], root);
  if (prefix.exitCode !== 0) return null;
  const passportPath = `${prefix.output.trim()}.passport.json`;
  const entry = await metadataOutput(
    ['git', 'ls-tree', '-z', '--full-tree', commitSha, '--', `:(literal)${passportPath}`],
    root,
  );
  if (entry.exitCode !== 0) return null;
  const record = entry.output.split('\0').find((line) => line.length > 0);
  if (record === undefined) return null;
  const match = /^(100644|100755) blob ([0-9a-f]{40})\t(.*)$/su.exec(record);
  if (!match || match[3] !== passportPath) return null;
  const [, , blobOid = ''] = match;
  const sizeOutcome = await metadataOutput(['git', 'cat-file', '-s', blobOid], root);
  if (sizeOutcome.exitCode !== 0) return null;
  const byteSize = Number(sizeOutcome.output.trim());
  if (
    !Number.isSafeInteger(byteSize) ||
    byteSize < 1 ||
    byteSize > COMMITTED_PASSPORT_MAX_BYTES
  ) {
    return null;
  }
  const blob = await runFiniteCommand({
    argv: ['git', 'cat-file', 'blob', blobOid],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: COMMITTED_PASSPORT_MAX_BYTES + 65_536 } },
    timeoutMs: COMMITTED_PASSPORT_TIMEOUT_MS,
  });
  if (blob.exitCode !== 0 || blob.stdout.byteLength !== byteSize) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(blob.stdout);
  } catch {
    // tolerates: non-UTF-8 committed .passport.json blob cannot be a valid minimal passport, failing closed.
    return null;
  }
}

/**
 * Every path `git status --porcelain=v1 -z` lists. A record is `XY path`; a rename or a copy is
 * followed by a second record that is the original path alone, with no status prefix.
 */
function porcelainPaths(output: string): string[] {
  const records = output.split('\0').filter((record) => record.length > 0);
  const paths: string[] = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index] ?? '';
    if (record.length <= 3) continue;
    paths.push(record.slice(3).replaceAll('\\', '/'));
    if (/^[RC]/.test(record) || /^.[RC]/.test(record)) {
      const original = records[index + 1];
      if (original !== undefined) paths.push(original.replaceAll('\\', '/'));
      index += 1;
    }
  }
  return paths;
}

/** The digest's exclusions, as `gateSource` and the candidate check take them. */
type DigestScope = {
  root: string;
  excludedPaths: readonly string[];
  excludedPatterns: readonly string[];
};

/**
 * The paths the gate reads where the working tree differs from the checked-out commit, below the
 * root and relative to it, or `null` when the root has no commit.
 */
async function changedGatePaths(input: DigestScope): Promise<string[] | null> {
  const head = await metadataOutput(
    ['git', 'rev-parse', '--verify', '-q', 'HEAD'],
    input.root,
  );
  if (head.exitCode !== 0) return null;
  /*
   * Porcelain paths are relative to the repository's top level whatever the working directory, while
   * the consumer and its exclusions are the root: a root below the top level reads only its subtree
   * and its paths without the prefix.
   */
  const prefix = await metadataOutput(['git', 'rev-parse', '--show-prefix'], input.root);
  if (prefix.exitCode !== 0)
    throw new Error('Cannot read where the root sits in its repository');
  const below = prefix.output.trim();
  const status = await metadataOutput(
    ['git', 'status', '--porcelain=v1', '--untracked-files=all', '-z', '--', '.'],
    input.root,
  );
  if (status.exitCode !== 0) throw new Error('Cannot read the state of the working tree');
  const excluded = gateExclusion(input);
  return porcelainPaths(status.output)
    .map((file) => (file.startsWith(below) ? file.slice(below.length) : file))
    .filter((file) => !excluded(file));
}

/**
 * The paths the gate reads where the working tree differs from `commit`, relative to the root:
 * tracked files that differ and files git does not track. A file the index hides from git is not
 * among them.
 */
async function pathsDifferingFrom(input: DigestScope, commit: string): Promise<string[]> {
  const tracked = await metadataOutput(
    ['git', 'diff', '--name-only', '-z', '--relative', commit, '--', '.'],
    input.root,
  );
  const untracked = await metadataOutput(
    ['git', 'ls-files', '--others', '--exclude-standard', '-z'],
    input.root,
  );
  if (tracked.exitCode !== 0 || untracked.exitCode !== 0)
    throw new Error(`Cannot compare the working tree with ${commit}`);
  const excluded = gateExclusion(input);
  return [...tracked.output.split('\0'), ...untracked.output.split('\0')]
    .filter((file) => file !== '' && !excluded(file))
    .sort();
}

/**
 * Where a gate ran: the commit checked out, its tree, and whether the files the gate reads
 * differed from that tree. `gateDigest` is what settles the question; these name it in the
 * terms a consumer already has, so "the gate passed on this commit" can be checked against git.
 */
export async function gateSource(input: DigestScope): Promise<GateSource> {
  const changed = await changedGatePaths(input);
  if (changed === null) return { commit: null, tree: null, dirty: true };
  const commit = await metadataOutput(['git', 'rev-parse', 'HEAD'], input.root);
  const tree = await metadataOutput(['git', 'rev-parse', 'HEAD^{tree}'], input.root);
  if (commit.exitCode !== 0 || tree.exitCode !== 0)
    throw new Error('Cannot read the tree of the checked-out commit');
  return {
    commit: commit.output.trim(),
    tree: tree.output.trim(),
    dirty: changed.length > 0,
  };
}

/** Why a gate attestation does not prove a candidate. */
export type CandidateGateRefusalCode =
  | 'absent'
  | 'devkit-unknown'
  | 'devkit-changed'
  | 'commands-changed'
  | 'runtime-changed'
  | 'unstable'
  | 'uncommitted'
  | 'other-commit'
  | 'changed';

export type CandidateGateProof =
  | {
      status: 'proven';
      candidate: string;
      gateDigest: string;
      attestationDigest: string;
    }
  | {
      status: 'refused';
      candidate: string;
      code: CandidateGateRefusalCode;
      reason: string;
    };

/** How many changed paths a refusal names before it counts the rest. */
const NAMED_CHANGED_PATHS = 5;

function namedPaths(paths: string[]): string {
  const named = paths.slice(0, NAMED_CHANGED_PATHS).join(', ');
  const rest = paths.length - NAMED_CHANGED_PATHS;
  return rest > 0 ? `${named} and ${rest} more` : named;
}

/** The attestation, or why there is none to judge by: missing, of a retired schema, damaged. */
async function storedAttestation(
  file: string,
): Promise<{ attestation: GateAttestation } | { reason: string }> {
  try {
    const attestation = await readGateAttestation(file);
    return attestation === null
      ? { reason: `there is no attestation of the current schema at ${file}` }
      : { attestation };
  } catch (error) {
    // tolerates: a retired or damaged attestation proves nothing; the refusal names what was wrong.
    return {
      reason: `the attestation at ${file} cannot be used: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Whether the consumer's gate attestation proves `candidate`, a commit: the gate this repository
 * declares ran to the end, on the DevKit that asks (`devkitVersion`, read from the Quality witness,
 * or from the attestation's verified `stepResults` / `devkitVersion` when `candidate`'s committed
 * `.passport.json` is a minimal identity/presentation passport), with the commands declared now,
 * on the runtime this machine has now, and on exactly the bytes of the commit's files the gate
 * reads (`commitGateDigest`). The working tree and the index are not trusted for the last part:
 * the digest is computed from git's objects.
 *
 * A refusal names its code and reason. One that did not prove the commit says whether the gate ran
 * on uncommitted changes of the working tree (naming the paths), or on another commit.
 */
export async function candidateGateProof(input: {
  root: string;
  candidate: string;
  devkitVersion: string;
}): Promise<CandidateGateProof> {
  const { candidate } = input;
  const refused = (
    code: CandidateGateRefusalCode,
    reason: string,
  ): CandidateGateProof => ({
    status: 'refused',
    candidate,
    code,
    reason,
  });
  const declaration = await loadGateDeclaration(input.root);
  const stored = await storedAttestation(declaration.attestationPath);
  if (!('attestation' in stored)) return refused('absent', stored.reason);
  const { attestation } = stored;
  if (attestation.quality.witnessed) {
    if (attestation.quality.version === 'unknown' || input.devkitVersion === 'unknown')
      return refused(
        'devkit-unknown',
        `the DevKit version is unknown (the gate ran on ${attestation.quality.version}, this command runs ${input.devkitVersion})`,
      );
    if (attestation.quality.version !== input.devkitVersion)
      return refused(
        'devkit-changed',
        `the gate ran on DevKit ${attestation.quality.version}, this command runs DevKit ${input.devkitVersion}`,
      );
  } else {
    const passport = classifyQualityPassportText(
      await readCommittedPassportText(declaration.root, candidate),
    );
    if (!passport.minimalIdentityPassport)
      return refused(
        'devkit-unknown',
        'the gate run left no Quality witness, so the DevKit it ran on is unknown; the gate declares `devkit-quality check` among its commands',
      );
    const recorded = recordedGateDevkitVersion(attestation);
    if (input.devkitVersion === 'unknown') {
      const ranOn =
        recorded.kind === 'single'
          ? recorded.version
          : recorded.kind === 'mixed'
            ? recorded.versions.join(', ')
            : 'unknown';
      return refused(
        'devkit-unknown',
        `the DevKit version is unknown (the gate ran on ${ranOn}, this command runs ${input.devkitVersion})`,
      );
    }
    if (recorded.kind === 'unknown')
      return refused(
        'devkit-unknown',
        `the gate run recorded no verified DevKit version for this minimal identity/presentation passport (this command runs DevKit ${input.devkitVersion})`,
      );
    if (recorded.kind === 'mixed')
      return refused(
        'devkit-changed',
        `the gate steps ran on conflicting DevKit versions (${recorded.versions.join(', ')}), this command runs DevKit ${input.devkitVersion}`,
      );
    if (recorded.version !== input.devkitVersion)
      return refused(
        'devkit-changed',
        `the gate ran on DevKit ${recorded.version}, this command runs DevKit ${input.devkitVersion}`,
      );
  }
  const experiment = gateExperimentRefusal({
    attestation,
    commands: declaration.gate.commands,
    toolIdentity: await currentGateToolIdentity(declaration),
  });
  if (experiment) return refused(experiment.code, experiment.reason);
  if (attestation.inputDigest !== attestation.gateDigest)
    return refused(
      'unstable',
      'the gate run did not prove that its source stayed the same',
    );
  const scope = {
    root: declaration.root,
    excludedPaths: excludedFromDigest(declaration),
    excludedPatterns: declaration.gate.impact.excludedPaths,
  };
  const gateDigest = await commitGateDigest({ ...scope, commit: candidate });
  if (gateDigest === attestation.gateDigest)
    return {
      status: 'proven',
      candidate,
      gateDigest,
      attestationDigest: attestation.attestationDigest,
    };
  const short = candidate.slice(0, 12);
  if ((await gateInputDigest(scope)) === attestation.gateDigest) {
    const changed = await pathsDifferingFrom(scope, candidate);
    return refused(
      'uncommitted',
      `the gate ran on the working tree, which differs from ${short} in ${changed.length > 0 ? namedPaths(changed) : 'files the index does not show as changed'}`,
    );
  }
  const ranOn = attestation.source?.commit;
  if (ranOn && ranOn !== candidate)
    return refused(
      'other-commit',
      `the gate ran on ${attestation.source?.dirty ? 'uncommitted changes on ' : ''}commit ${ranOn.slice(0, 12)}, the candidate is ${short}`,
    );
  return refused(
    'changed',
    `the files the gate reads at ${short} are not the ones it ran on`,
  );
}
