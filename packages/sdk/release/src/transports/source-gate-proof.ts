import { randomBytes } from 'node:crypto';
import { readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { BUN_INSPECTOR_STRIPPED_ENVIRONMENT } from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { gateToolIdentity } from '../../../src/gate-attestation.ts';
import {
  type GateToolIdentity,
  GateToolIdentitySchema,
} from '../../../src/gate-tool-identity.ts';
import { devkitPackageRoot } from '../../../src/package-root.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { partitionReleaseGatesByExecution } from '../contract/commands.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { gateStateEnvironment } from '../engine/gate-state.ts';
import type { GateReadsSchema } from '../plan/component-plan.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import { releaseGateDeclarationDigest } from '../plan/gate-execution.ts';

/**
 * A green run of a project's source gates, kept by the machine that ran it so a release of the
 * same tree can count it instead of running the gates again.
 *
 * A source gate promises that its verdict depends only on the committed tree and the declared
 * toolchain. What else it could read is in the key: the tree, the gate declaration, the DevKit
 * that ran it, Bun, and the environment its commands received. The environment is kept as one
 * salted digest per variable, so a miss can name the variables that differ without the record
 * holding a value.
 */
const SourceGateProofSchema = z.strictObject({
  schemaVersion: z.literal(1),
  tree: z.string().regex(/^[0-9a-f]{40,64}$/),
  declarationDigest: Sha256HexSchema,
  suite: z.string().min(1),
  toolIdentity: GateToolIdentitySchema,
  salt: Sha256HexSchema,
  environment: z.record(z.string(), Sha256HexSchema),
  gates: z.array(z.string().min(1)).min(1),
  /** No gate cache was restored: the run proved the tree from scratch, as a full plan needs. */
  fromScratch: z.boolean(),
  runId: z.string().min(1),
  recordedAt: UtcInstantSchema,
  /** The run proved the tree before DevKit wrote this version into it, and nothing else. */
  beforeVersion: z.string().min(1).optional(),
  proofDigest: Sha256HexSchema,
});
export type SourceGateProof = z.infer<typeof SourceGateProofSchema>;

/** Where a counted run came from, as the sealed evidence says it. */
export interface SourceGateProofOrigin {
  runId: string;
  recordedAt: string;
}

/**
 * The DevKit that runs the gates, as the gate caches name it: the installed suite's version.
 * On a node the runner's digest stands for the engine; on the operator's machine, this.
 */
export async function installedSuiteIdentity(): Promise<string> {
  const manifest = z
    .object({ version: z.string().min(1) })
    .parse(await Bun.file(path.join(devkitPackageRoot, 'package.json')).json());
  return `suite-${manifest.version}`;
}

/** Stands for the gate run's own state root, which is new for every run. */
const GATE_STATE_PLACEHOLDER = '/devkit-gate-state';

/**
 * Variables that name the invocation rather than feed the gates: the package script that started
 * the release (`bun run deploy` and `bun run release:check` differ there and nowhere else), the
 * shell's own bookkeeping, the terminal session, and DevKit's coordination of the run (its run
 * places, sockets, progress stream and compiler places), which the engine sets for each run.
 */
const INVOCATION_ENVIRONMENT = new Set([
  'npm_lifecycle_event',
  'npm_lifecycle_script',
  'npm_command',
  'npm_execpath',
  'npm_node_execpath',
  'npm_package_json',
  'STITCHKIT_STEPS',
  '_',
  'OLDPWD',
  'SHLVL',
  'SSH_CLIENT',
  'SSH_CONNECTION',
  'SSH_TTY',
  'TMUX_PANE',
  'STY',
  'WINDOW',
  'TERM_SESSION_ID',
  'XDG_SESSION_ID',
  'INVOCATION_ID',
  'JOURNAL_STREAM',
  ...Object.keys(BUN_INSPECTOR_STRIPPED_ENVIRONMENT),
]);

function namesTheInvocation(name: string): boolean {
  return INVOCATION_ENVIRONMENT.has(name) || name.startsWith('DEVKIT_');
}

/**
 * The environment the source gates of `project` run in, as the key reads it: the inherited one
 * without the variables that name the invocation, and the gates' state names pointed at one
 * stand-in root, since the real one is new for every run.
 */
function sourceGateEnvironment(
  project: RepositoryReleaseProject,
  ambient: Readonly<Record<string, string | undefined>> = Bun.env,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(ambient))
    if (value !== undefined && !namesTheInvocation(name)) environment[name] = value;
  return {
    ...environment,
    ...gateStateEnvironment({ project, stateRoot: GATE_STATE_PLACEHOLDER }),
  };
}

function digestEnvironment(
  environment: Record<string, string>,
  salt: string,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(environment)
      .sort()
      .map((name) => [name, sha256Hex(`${salt}\0${name}\0${environment[name]}`)]),
  );
}

async function treeOf(repositoryRoot: string, sha: string): Promise<string> {
  return (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', `${sha}^{tree}`],
      cwd: repositoryRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout.trim();
}

function proofFile(stateRoot: string, tree: string): string {
  return path.join(stateRoot, 'source-gate-proofs', `${tree}.json`);
}

/** Source gates of the set that declare they read `what`. */
function gatesReading(
  what: z.infer<typeof GateReadsSchema>,
  project: RepositoryReleaseProject,
  gates: readonly string[],
) {
  const definitions = project.componentCommands?.gates ?? {};
  return gates.filter((id) => definitions[id]?.reads?.includes(what));
}

async function writeProof(
  stateRoot: string,
  content: Omit<SourceGateProof, 'proofDigest'>,
): Promise<void> {
  const proof = SourceGateProofSchema.parse({
    ...content,
    proofDigest: canonicalDigest(content),
  });
  const file = proofFile(stateRoot, proof.tree);
  await mkdirExactMode(path.dirname(file), { mode: 0o700, recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFileExactMode(temporary, `${canonicalJson(proof)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** The record of a tree, or the reason there is none to count. */
async function readProof(
  stateRoot: string,
  tree: string,
): Promise<{ proof: SourceGateProof } | { reason: string }> {
  try {
    const proof = SourceGateProofSchema.parse(
      JSON.parse(await readFile(proofFile(stateRoot, tree), 'utf8')),
    );
    const { proofDigest, ...content } = proof;
    if (canonicalDigest(content) !== proofDigest)
      throw new Error('its digest is not the digest of what it says');
    if (proof.tree !== tree) throw new Error(`it names tree ${proof.tree}`);
    return { proof };
  } catch (error) {
    // tolerates: a record that is absent or unreadable is a miss with its reason; the gates run.
    return {
      reason: isMissing(error)
        ? `no green run of the source gates is recorded for tree ${tree.slice(0, 12)}`
        : `the record of tree ${tree.slice(0, 12)} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Keep a green source-gate run of `sha` for a later release of the same tree. Nothing is kept for
 * a set with a gate that reads the network: its verdict is not the tree's alone.
 */
export async function recordSourceGateProof(input: {
  stateRoot: string;
  project: RepositoryReleaseProject;
  repositoryRoot: string;
  sha: string;
  gates: readonly string[];
  fromScratch: boolean;
  runId: string;
  ambient?: Readonly<Record<string, string | undefined>>;
}): Promise<'recorded' | 'network'> {
  if (gatesReading('network', input.project, input.gates).length > 0) return 'network';
  const salt = randomBytes(32).toString('hex');
  await writeProof(input.stateRoot, {
    schemaVersion: 1,
    tree: await treeOf(input.repositoryRoot, input.sha),
    declarationDigest: releaseGateDeclarationDigest(input.project),
    suite: await installedSuiteIdentity(),
    toolIdentity: gateToolIdentity(),
    salt,
    environment: digestEnvironment(
      sourceGateEnvironment(input.project, input.ambient),
      salt,
    ),
    gates: [...input.gates],
    fromScratch: input.fromScratch,
    runId: input.runId,
    recordedAt: new Date().toISOString(),
  });
  return 'recorded';
}

/**
 * Let the green run of `source` stand for `named`, the commit DevKit made of it by writing `version`
 * and its notes. The caller made that commit and knows that it holds nothing else. Without a record
 * of `source` nothing is kept, and the gates run.
 */
export async function carrySourceGateProof(input: {
  stateRoot: string;
  repositoryRoot: string;
  source: string;
  named: string;
  version: string;
}): Promise<void> {
  const found = await readProof(
    input.stateRoot,
    await treeOf(input.repositoryRoot, input.source),
  );
  if (!('proof' in found)) return;
  const { proofDigest: _ofTheSource, ...content } = found.proof;
  await writeProof(input.stateRoot, {
    ...content,
    tree: await treeOf(input.repositoryRoot, input.named),
    beforeVersion: input.version,
  });
}

export type SourceGateProofLookup =
  { status: 'reused'; proof: SourceGateProof } | { status: 'miss'; reason: string };

function differingNames(
  recorded: Record<string, string>,
  current: Record<string, string>,
): string[] {
  const names = new Set([...Object.keys(recorded), ...Object.keys(current)]);
  return [...names].filter((name) => recorded[name] !== current[name]).sort();
}

function describeToolIdentity(identity: GateToolIdentity): string {
  return `${identity.runtime} ${identity.version}`;
}

/**
 * Whether a recorded green run stands for the source gates this release plans on `sha`, and when
 * it does not, the one reason a person reads: the first part of the key that differs.
 */
export async function findSourceGateProof(input: {
  stateRoot: string;
  project: RepositoryReleaseProject;
  repositoryRoot: string;
  sha: string;
  plan: ComponentReleasePlan;
  ambient?: Readonly<Record<string, string | undefined>>;
}): Promise<SourceGateProofLookup> {
  const planned = partitionReleaseGatesByExecution(input.project, input.plan).source;
  const network = gatesReading('network', input.project, planned);
  if (network.length > 0)
    return {
      status: 'miss',
      reason: `${network.join(', ')} read${network.length === 1 ? 's' : ''} the network, so no earlier run stands for ${network.length === 1 ? 'it' : 'them'}`,
    };
  const found = await readProof(
    input.stateRoot,
    await treeOf(input.repositoryRoot, input.sha),
  );
  if (!('proof' in found)) return { status: 'miss', reason: found.reason };
  const { proof } = found;
  const versioned = gatesReading('version', input.project, planned);
  if (proof.beforeVersion !== undefined && versioned.length > 0)
    return {
      status: 'miss',
      reason: `${versioned.join(', ')} read${versioned.length === 1 ? 's' : ''} the version, and the recorded run is from before ${proof.beforeVersion} was written`,
    };
  if (proof.declarationDigest !== releaseGateDeclarationDigest(input.project))
    return {
      status: 'miss',
      reason: 'the gate declaration changed since the recorded run',
    };
  const suite = await installedSuiteIdentity();
  if (proof.suite !== suite)
    return {
      status: 'miss',
      reason: `the recorded run used DevKit ${proof.suite}, this release ${suite}`,
    };
  const toolIdentity = gateToolIdentity();
  if (canonicalDigest(proof.toolIdentity) !== canonicalDigest(toolIdentity))
    return {
      status: 'miss',
      reason: `the recorded run used ${describeToolIdentity(proof.toolIdentity)}, this release ${describeToolIdentity(toolIdentity)}`,
    };
  const differing = differingNames(
    proof.environment,
    digestEnvironment(sourceGateEnvironment(input.project, input.ambient), proof.salt),
  );
  if (differing.length > 0)
    return {
      status: 'miss',
      reason: `the environment differs from the recorded run's in ${differing.slice(0, 8).join(', ')}${differing.length > 8 ? ` and ${differing.length - 8} more` : ''}`,
    };
  const uncovered = planned.filter((id) => !proof.gates.includes(id));
  if (uncovered.length > 0)
    return {
      status: 'miss',
      reason: `the recorded run did not run ${uncovered.join(', ')}`,
    };
  if (input.plan.kind === 'full' && !proof.fromScratch)
    return {
      status: 'miss',
      reason:
        'a full plan is proven from scratch, and the recorded run restored gate caches',
    };
  return { status: 'reused', proof };
}

/** The line a release prints about its source gates before it runs or counts them. */
export function describeSourceGateProofLookup(lookup: SourceGateProofLookup): string {
  if (lookup.status === 'miss') return `→ source gates: run (${lookup.reason})`;
  const { runId, recordedAt, beforeVersion } = lookup.proof;
  const tree =
    beforeVersion === undefined
      ? 'on this tree'
      : `on this tree before version ${beforeVersion} was written`;
  return `→ source gates: counted the green run ${runId} recorded ${recordedAt} ${tree}; not run again`;
}
