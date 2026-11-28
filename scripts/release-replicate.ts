#!/usr/bin/env bun
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from 'stitchdevkit';
import { z } from 'zod';
import {
  type NodeOwnerSourceApproval,
  NodeOwnerSourceApprovalSchema,
} from '../packages/sdk/release/src/node/update/owner-source-identity.ts';
import { NodeOwnerSourceUpdateAnswerSchema } from '../packages/sdk/release/src/node/update/owner-source-update.ts';
import {
  NodeSurfaceUpdateSchema,
  nodeSurfaceConverged,
} from '../packages/sdk/release/src/node/update/surface-update.ts';
import { frozenOwnerSourcePaths } from './release-owner-approval.ts';
import {
  carryOwnerSourceInstaller,
  verifyOwnerSourceInstaller,
} from './release-owner-bootstrap.ts';
import { PullReplicasSchema, updatePullReplicas } from './release-pull-replicas.ts';
import { replicaStagingCommand } from './release-replica-staging.ts';
import { readOwnerProfile } from './release-transaction/owner-profile.ts';

/** Transport destinations are machine facts; the separately frozen owner approval names executable bytes. */
const AbsoluteCarrierPathSchema = z
  .string()
  .regex(/^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/)
  .refine((value) => path.posix.normalize(value) === value, {
    error: 'carrier paths must be canonical absolute paths',
  });
export const ReplicaSchema = z
  .strictObject({
    label: z.string().min(1).max(64),
    host: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._@:[\]-]*$/)
      .max(255),
    originRoot: AbsoluteCarrierPathSchema,
    stagingRoot: AbsoluteCarrierPathSchema,
    trustKey: AbsoluteCarrierPathSchema,
  })
  .refine(
    (replica) =>
      replica.stagingRoot !== replica.originRoot &&
      !replica.originRoot.startsWith(`${replica.stagingRoot}/`) &&
      !replica.stagingRoot.startsWith(`${replica.originRoot}/`),
    { error: 'replica staging must be apart from the store it feeds' },
  )
  .refine(
    (replica) =>
      [replica.stagingRoot, replica.originRoot].every(
        (root) => replica.trustKey !== root && !replica.trustKey.startsWith(`${root}/`),
      ),
    { error: 'replica trust key must be outside disposable staging and payload store' },
  );
export const DeclarationSchema = z.strictObject({
  schema: z.literal('release-origin-replicas/v1'),
  originRoot: AbsoluteCarrierPathSchema,
  trustKey: AbsoluteCarrierPathSchema,
  replicas: z.array(ReplicaSchema).min(1),
  pullReplicas: PullReplicasSchema.optional(),
});
export type ReplicaCarrier = (
  command: string[],
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
const spawned: ReplicaCarrier = async (command) => {
  const [executable, ...args] = command;
  if (!executable) throw new Error('A carrier command names an executable');
  const outcome = await runFiniteCommand({
    argv: [executable, ...args],
    environment: 'ambient',
    descendants: {
      leave: 'the configured SSH connection master serves subsequent owner operations',
    },
    output: { capture: { maxBytes: 8 * 1024 * 1024 } },
    timeoutMs: 30 * 60_000,
  });
  return {
    ok: outcome.exitCode === 0,
    stdout: commandText(outcome, 'stdout', { trim: false }),
    stderr: commandText(outcome, 'stderr', { trim: true }).slice(-2_000),
  };
};

export function options(args: string[]) {
  let declaration = '/etc/stitchdevkit/replicas.json';
  let skipUpdate = false;
  let installer: string | undefined;
  let approvalFile: string | undefined;
  let ownerFrozen = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--no-update') {
      skipUpdate = true;
      continue;
    }
    if (flag === '--owner-frozen') {
      ownerFrozen = true;
      continue;
    }
    if (
      flag !== '--declaration' &&
      flag !== '--owner-installer' &&
      flag !== '--owner-approval'
    )
      throw new Error(`Unknown option: ${flag ?? '<missing>'}`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`${flag} needs a path`);
    if (flag === '--declaration') declaration = value;
    if (flag === '--owner-installer') installer = value;
    if (flag === '--owner-approval') approvalFile = value;
  }
  /* The carrier never issues an approval: it reads one the release owner froze, named here or by --owner-frozen. */
  if (ownerFrozen ? installer || approvalFile : !installer || !approvalFile)
    throw new Error(
      'Replication requires an independently frozen --owner-approval and its --owner-installer, or --owner-frozen for the ones the release owner froze',
    );
  return { declaration, skipUpdate, installer, approvalFile, ownerFrozen };
}

export interface ReplicaOutcome {
  label: string;
  status: string;
  detail: string;
  update?: string;
}
export function surfaceUpdateFailure(answer: {
  ok: boolean;
  stdout: string;
  stderr: string;
}): string | null {
  if (!answer.ok) return answer.stderr || 'node updater exited unsuccessfully';
  let value: unknown;
  try {
    value = JSON.parse(answer.stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    return 'node updater answered nothing readable';
  }
  const outcome = NodeSurfaceUpdateSchema.safeParse(value);
  if (!outcome.success) return 'node updater answered an invalid receipt';
  return nodeSurfaceConverged(outcome.data)
    ? null
    : `node updater refused convergence: ${outcome.data.status}`;
}
export function replicationExitCode(results: readonly ReplicaOutcome[]) {
  return results.some(
    (one) => one.status === 'failed' || one.status === 'adopted-not-updated',
  )
    ? 1
    : 0;
}

function ownerAnswer(
  label: string,
  answer: Awaited<ReturnType<ReplicaCarrier>>,
  skipUpdate: boolean,
): ReplicaOutcome {
  let value: unknown;
  let unreadable: string | undefined;
  try {
    value = JSON.parse(answer.stdout.trim().split('\n').at(-1) ?? '');
  } catch (cause) {
    unreadable = cause instanceof Error ? cause.message : String(cause);
  }
  const parsed = NodeOwnerSourceUpdateAnswerSchema.safeParse(value);
  if (unreadable !== undefined || !parsed.success)
    return {
      label,
      status: 'failed',
      detail: [
        answer.stderr,
        `owner installer answered no valid receipt: ${unreadable ?? (parsed.success ? '' : parsed.error.message)}`,
      ]
        .filter(Boolean)
        .join('; '),
    };
  const surface = parsed.data.surface;
  const update = surface ? JSON.stringify(surface) : undefined;
  if ((!skipUpdate && surface === null) || (surface && !nodeSurfaceConverged(surface)))
    return {
      label,
      status: 'adopted-not-updated',
      detail:
        answer.stderr || `surface refused convergence: ${surface?.status ?? 'missing'}`,
      ...(update ? { update } : {}),
    };
  if (!answer.ok)
    return {
      label,
      status: 'failed',
      detail: answer.stderr || 'owner installer exited unsuccessfully',
    };
  return {
    label,
    status: parsed.data.replication?.status ?? 'local',
    detail: JSON.stringify(value),
    ...(update ? { update } : {}),
  };
}

type PreparedReplica = {
  originRoot: string;
  trustKey: string;
  replica: z.infer<typeof ReplicaSchema>;
  installer: string;
  approval: NodeOwnerSourceApproval;
  skipUpdate?: boolean;
  retainedRoots?: readonly string[];
  retainedKeys?: readonly string[];
  carry?: ReplicaCarrier;
};
async function replicatePrepared(input: PreparedReplica): Promise<ReplicaOutcome> {
  // Callers of the typed function can still supply unchecked runtime values.
  const replica = ReplicaSchema.parse(input.replica);
  const retainedRoots = [...new Set([input.originRoot, ...(input.retainedRoots ?? [])])];
  const retainedKeys = [...new Set([input.trustKey, ...(input.retainedKeys ?? [])])];
  if (
    retainedRoots.some(
      (root) =>
        root === replica.stagingRoot ||
        root.startsWith(`${replica.stagingRoot}/`) ||
        replica.stagingRoot.startsWith(`${root}/`),
    ) ||
    retainedKeys.some(
      (key) => key === replica.stagingRoot || key.startsWith(`${replica.stagingRoot}/`),
    )
  )
    throw new Error('replica-retained-path-overlap');
  const staging = { ...replica, retainedRoots, retainedKeys };
  const carry = input.carry ?? spawned;
  const failed = (detail: string): ReplicaOutcome => ({
    label: replica.label,
    status: 'failed',
    detail,
  });
  const prepared = await carry([
    'ssh',
    replica.host,
    replicaStagingCommand(staging, 'prepare'),
  ]);
  if (!prepared.ok) return failed(`staging could not be prepared: ${prepared.stderr}`);
  try {
    /*
     * An object is named by its digest, so a name and a size the replica's store already holds
     * are those bytes, and the staging copy is a hard link to them. Compared by time as well, as
     * `-a` compares, nothing matched: the store writes a file when it copies it, so every release
     * carried the whole store again (2.7 GB in 5 438 files on 2026-11-25), and over a replica's
     * slow link that was nearly ten minutes of the replication stage. Times are not carried for
     * objects, because a link takes the store's own. The rest of the tree is small and keeps `-a`.
     */
    const objects = await carry([
      'rsync',
      '-rlpgoD',
      '--size-only',
      `--link-dest=${replica.originRoot}/objects`,
      `${input.originRoot}/objects/`,
      `${replica.host}:${replica.stagingRoot}/objects/`,
    ]);
    if (!objects.ok) return failed(`the objects could not be carried: ${objects.stderr}`);
    const copied = await carry([
      'rsync',
      '-a',
      `--link-dest=${replica.originRoot}`,
      '--exclude',
      'replica.json',
      '--exclude',
      '/locks/',
      '--exclude',
      '/objects/',
      `${input.originRoot}/`,
      `${replica.host}:${replica.stagingRoot}/`,
    ]);
    if (!copied.ok) return failed(`the tree could not be carried: ${copied.stderr}`);
    const installed = await carryOwnerSourceInstaller({
      installer: input.installer,
      approval: input.approval,
      trustKey: replica.trustKey,
      sourceRoot: replica.stagingRoot,
      originRoot: replica.originRoot,
      stagingRoot: replica.stagingRoot,
      host: replica.host,
      skipUpdate: input.skipUpdate,
      carry,
    });
    return ownerAnswer(replica.label, installed, input.skipUpdate === true);
  } finally {
    const drained = await carry([
      'ssh',
      replica.host,
      replicaStagingCommand(staging, 'remove'),
    ]);
    if (!drained.ok)
      console.error(`${replica.label}: staging removal failed: ${drained.stderr}`);
  }
}
export async function replicate(input: PreparedReplica): Promise<ReplicaOutcome> {
  await verifyOwnerSourceInstaller(input);
  return replicatePrepared(input);
}

export interface ReplicationDependencies {
  readDeclaration(file: string): Promise<z.infer<typeof DeclarationSchema>>;
  readApproval(file: string): Promise<NodeOwnerSourceApproval>;
  /** Where the release owner froze this release's approval and installer (`release-owner-approval.ts`). */
  ownerFrozen(): Promise<{ approval: string; installer: string }>;
  verifyInstaller: typeof verifyOwnerSourceInstaller;
  carry: ReplicaCarrier;
  pull?: typeof updatePullReplicas;
}
const installedDependencies: ReplicationDependencies = {
  readDeclaration: async (file) =>
    DeclarationSchema.parse(JSON.parse(await readFile(file, 'utf8'))),
  readApproval: async (file) =>
    NodeOwnerSourceApprovalSchema.parse(JSON.parse(await readFile(file, 'utf8'))),
  verifyInstaller: verifyOwnerSourceInstaller,
  ownerFrozen: async () => frozenOwnerSourcePaths(await readOwnerProfile()),
  carry: spawned,
};
export async function runReplication(
  args: string[],
  dependencies: ReplicationDependencies = installedDependencies,
) {
  const given = options(args);
  const frozen = given.ownerFrozen ? await dependencies.ownerFrozen() : null;
  const parsed = {
    ...given,
    installer: frozen?.installer ?? given.installer ?? '',
    approvalFile: frozen?.approval ?? given.approvalFile ?? '',
  };
  const declaration = DeclarationSchema.parse(
    await dependencies.readDeclaration(parsed.declaration),
  );
  const approval = NodeOwnerSourceApprovalSchema.parse(
    await dependencies.readApproval(parsed.approvalFile),
  );
  await dependencies.verifyInstaller({
    installer: parsed.installer,
    approval,
    originRoot: declaration.originRoot,
    trustKey: declaration.trustKey,
  });
  const retainedRoots = declaration.replicas.map((replica) => replica.originRoot);
  const retainedKeys = declaration.replicas.map((replica) => replica.trustKey);
  const replicas = Promise.allSettled(
    declaration.replicas.map((replica) =>
      replicatePrepared({
        ...declaration,
        replica,
        installer: parsed.installer,
        approval,
        skipUpdate: parsed.skipUpdate,
        retainedRoots,
        retainedKeys,
        carry: dependencies.carry,
      }),
    ),
  );
  const publisher = parsed.skipUpdate
    ? null
    : carryOwnerSourceInstaller({
        installer: parsed.installer,
        approval,
        trustKey: declaration.trustKey,
        sourceRoot: declaration.originRoot,
        originRoot: declaration.originRoot,
        stagingRoot: `${declaration.originRoot}.publisher-bootstrap`,
        carry: dependencies.carry,
      });
  /*
   * A pull replica is reached through this machine's Wire agent, and updating the publisher's own
   * surface restarts that agent: a pull asked while it restarts is refused ("the local agent is
   * shutting down"), so the pulls start after the publisher's update has settled.
   */
  const pullReplicas = declaration.pullReplicas;
  const pulls =
    pullReplicas && !parsed.skipUpdate
      ? Promise.allSettled([publisher]).then(() =>
          (dependencies.pull ?? updatePullReplicas)({
            declaration: pullReplicas,
            approval,
          }),
        )
      : Promise.resolve([]);
  const [replicaOutcome, publisherOutcome, pullOutcome] = await Promise.allSettled([
    replicas,
    publisher,
    pulls,
  ]);
  if (replicaOutcome.status === 'rejected') throw replicaOutcome.reason;
  if (publisherOutcome.status === 'rejected') throw publisherOutcome.reason;
  if (pullOutcome.status === 'rejected') throw pullOutcome.reason;
  const results: ReplicaOutcome[] = [];
  for (const outcome of replicaOutcome.value) {
    if (outcome.status === 'rejected') throw outcome.reason;
    results.push(outcome.value);
  }
  if (publisherOutcome.value !== null)
    results.push(ownerAnswer('publisher', publisherOutcome.value, false));
  results.push(...pullOutcome.value);
  return { results };
}
if (import.meta.main) {
  const { results } = await runReplication(Bun.argv.slice(2));
  console.log(
    JSON.stringify(
      { schema: 'release-origin-replication/v1', replicas: results },
      null,
      2,
    ),
  );
  process.exit(replicationExitCode(results));
}
