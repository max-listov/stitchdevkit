import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/index.ts';
import {
  NODE_ROOT_ENVIRONMENT,
  nodeTargetRoot,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
  underNodeRoot,
} from '../../../src/node-target-root.ts';
import { osAccountOf } from '../../../src/os-account.ts';
import type { RunProgressVisibility } from '../../../src/run-progress-contract.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { RunWorkloadError } from '../run/workload/errors.ts';
import { formatPolicyIoDetail, readNodeProfileStateRoot } from './profile-state-root.ts';

/** Optional lightweight file-lock run queue configuration (no systemd/cgroup required). */
export const NODE_RUN_QUEUE_POLICY_FILE = 'run-queue-policy.json';

export const NodeRunQueuePolicyFileSchema = z.strictObject({
  schema: z.literal('node-run-queue/v1'),
  concurrentRuns: z.number().int().positive().default(1),
  stateRoot: z.string().startsWith('/').optional(),
});
type NodeRunQueuePolicyFile = z.infer<typeof NodeRunQueuePolicyFileSchema>;

export interface NodeRunQueuePolicy {
  concurrentRuns: number;
  stateRoot: string;
  policyFile: string;
  policyDirectory: string;
  visibility: RunProgressVisibility;
}

/** Account-local state root beside `named-runs` and `run-progress`, rooted under `DEVKIT_NODE_ROOT` when staged. */
export async function accountRunQueueStateRoot(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<string | null> {
  const uid = process.geteuid?.();
  if (uid === undefined) return null;
  // tolerates: restricted test environment without OS passwd entry yields no account-local queue policy.
  const account = await osAccountOf(uid).catch(() => null);
  if (account === null) return null;
  const targetRoot =
    environment[NODE_ROOT_ENVIRONMENT] !== undefined
      ? path.resolve(environment[NODE_ROOT_ENVIRONMENT])
      : '/';
  return path.join(
    underNodeRoot(targetRoot, account.home),
    '.local',
    'state',
    'stitchdevkit',
  );
}

/**
 * The account's state directory when the active `run-queue-policy.json` lies there, and `null` when it
 * lies beside the node profile (`profileDirectory`) or nowhere. Only the place is read, so a file that
 * does not parse is still found and can be judged.
 */
export async function accountRunQueuePolicyDirectory(
  profileDirectory: string,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<string | null> {
  const present = async (directory: string) =>
    (await lstatOrNull(path.join(directory, NODE_RUN_QUEUE_POLICY_FILE))) !== null;
  if (await present(profileDirectory)) return null;
  const account = await accountRunQueueStateRoot(environment);
  return account !== null && (await present(account)) ? account : null;
}

async function readQueuePolicyAt(file: string): Promise<NodeRunQueuePolicyFile | null> {
  const raw = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw new RunWorkloadError(
      'run-queue-policy-unreadable',
      `queue policy IO failed for ${file} (${formatPolicyIoDetail(error)})`,
      {
        cause: error,
      },
    );
  });
  if (raw === null) return null;
  const parsedJson = parseJsonOrNull(raw);
  if (parsedJson === null) {
    throw new RunWorkloadError(
      'run-queue-policy-unreadable',
      `${file} is not valid JSON`,
    );
  }
  const parsed = NodeRunQueuePolicyFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new RunWorkloadError(
      'run-queue-policy-unreadable',
      `${file} is not a node-run-queue/v1 document: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

/**
 * Read the optional lightweight file-lock run-queue policy (`run-queue-policy.json`).
 *
 * Resolution order:
 * 1. Explicit `configFile` (for tests or direct callers).
 * 2. Beside `profileFile` (when given explicitly, only that directory is inspected).
 * 3. On ambient hosts (when `DEVKIT_REFUSE_REAL_NODE_ROOT=1` is not blocking real host roots):
 *    first beside the installed node profile (`~/Library/Application Support/StitchDevKit/apps/`
 *    on macOS or `/etc/stitchdevkit/` on Linux), then account-local
 *    `~/.local/state/stitchdevkit/run-queue-policy.json`.
 *
 * Absence returns `null` (preserving `unmanaged` behaviour). A present file that fails to parse or
 * cannot be read throws `run-queue-policy-unreadable`.
 */
export async function readNodeRunQueuePolicy(
  input: {
    profileFile?: string;
    configFile?: string;
    environment?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<NodeRunQueuePolicy | null> {
  const environment = input.environment ?? Bun.env;

  if (input.configFile !== undefined) {
    const resolved = path.resolve(input.configFile);
    const parsed = await readQueuePolicyAt(resolved);
    if (parsed === null) return null;
    return {
      concurrentRuns: parsed.concurrentRuns,
      stateRoot: parsed.stateRoot ?? path.dirname(resolved),
      policyFile: resolved,
      policyDirectory: path.dirname(resolved),
      visibility: 'private',
    };
  }

  if (input.profileFile !== undefined) {
    const resolvedProfile = path.resolve(input.profileFile);
    const policyDirectory = path.dirname(resolvedProfile);
    const policyFile = path.join(policyDirectory, NODE_RUN_QUEUE_POLICY_FILE);
    const parsed = await readQueuePolicyAt(policyFile);
    if (parsed === null) return null;
    const stateRoot =
      parsed.stateRoot ??
      (await readNodeProfileStateRoot(resolvedProfile, 'run-queue-policy-unreadable')) ??
      policyDirectory;
    return {
      concurrentRuns: parsed.concurrentRuns,
      stateRoot,
      policyFile,
      policyDirectory,
      visibility: process.platform === 'darwin' ? 'private' : 'group',
    };
  }

  if (
    environment[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1' &&
    environment[NODE_ROOT_ENVIRONMENT] === undefined
  ) {
    return null;
  }

  let profileFile: string | null = null;
  try {
    // Respect staged DEVKIT_NODE_ROOT without throwing on ambient lookups.
    nodeTargetRoot({ targetRoot: environment[NODE_ROOT_ENVIRONMENT] });
    profileFile = await resolveHostAppsProfileFile({});
  } catch {
    // tolerates: target root refusal leaves ambient profile lookup empty.
    profileFile = null;
  }

  if (profileFile !== null) {
    const policyDirectory = path.dirname(profileFile);
    const policyFile = path.join(policyDirectory, NODE_RUN_QUEUE_POLICY_FILE);
    const parsed = await readQueuePolicyAt(policyFile);
    if (parsed !== null) {
      const stateRoot =
        parsed.stateRoot ??
        (await readNodeProfileStateRoot(profileFile, 'run-queue-policy-unreadable')) ??
        (await accountRunQueueStateRoot(environment)) ??
        policyDirectory;
      return {
        concurrentRuns: parsed.concurrentRuns,
        stateRoot,
        policyFile,
        policyDirectory,
        visibility: process.platform === 'darwin' ? 'private' : 'group',
      };
    }
  }

  const accountStateRoot = await accountRunQueueStateRoot(environment);
  if (accountStateRoot === null) return null;
  const accountPolicyFile = path.join(accountStateRoot, NODE_RUN_QUEUE_POLICY_FILE);
  const accountParsed = await readQueuePolicyAt(accountPolicyFile);
  if (accountParsed === null) return null;
  return {
    concurrentRuns: accountParsed.concurrentRuns,
    stateRoot: accountParsed.stateRoot ?? accountStateRoot,
    policyFile: accountPolicyFile,
    policyDirectory: accountStateRoot,
    visibility: 'private',
  };
}
