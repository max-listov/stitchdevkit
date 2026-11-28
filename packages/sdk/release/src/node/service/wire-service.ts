import { appendFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  canonicalDigest,
  lstatOrNull,
  mkdirExactMode,
  readTextOrNull,
} from '../../../../src/index.ts';
import type { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import {
  registerNodeObservationDeclaration,
  unregisterNodeServiceDeclaration,
} from '../observation/declaration.ts';
import { publishNodeServiceDeclaration } from './declare.ts';
import { WireServiceSocketRefusal, waitForWireSocket } from './socket-state.ts';
import {
  assertWireServiceFence,
  readWireDescriptor,
  type WireServiceFence,
  withWireServiceLock,
} from './wire-service-fence.ts';
import {
  type WireServicesProfile,
  wireServiceDeclaration,
  wireServicePolicyFor,
} from './wire-service-policy.ts';

/**
 * Declare and withdraw the Wire service an application or a stand serves.
 *
 * The application owns the descriptor and the socket it listens on; the node owns who may call. This is
 * the one place that joins them, so an installer, a deploy script and an operator all reach the same
 * files in the same order, from the same policy. Idempotent in both directions: declaring what is
 * already declared writes nothing the wire agent watches, and withdrawing what is not declared is an
 * answer, not an error.
 */
export type WireServiceAnswer =
  | { schema: 'node-wire-service/v1'; status: 'not-declared'; detail: string }
  | {
      schema: 'node-wire-service/v1';
      status: 'would-publish';
      service: string;
      path: string;
      nodeConfigFile: string;
      callers: number;
    }
  | {
      schema: 'node-wire-service/v1';
      status: 'published';
      service: string;
      path: string;
      sha256: string;
      callers: number;
      listing: 'listed' | 'already-listed';
    }
  | {
      schema: 'node-wire-service/v1';
      status: 'withdrawn' | 'would-withdraw' | 'not-published';
      service: string;
      path: string;
    };

type Platform = ReturnType<typeof hostAppsPlatformPaths>;

const JOURNAL_FILE = 'wire-service-journal.jsonl';

function declared(profile: HostAppsProfile): WireServicesProfile | null {
  return profile.wireServices ?? null;
}

function nodeConfigFileIn(targetRoot: string, file: string): string {
  return targetRoot === '/' ? file : path.join(path.resolve(targetRoot), file.slice(1));
}

function wireServiceFiles(serviceRoot: string, service: string) {
  const root = path.resolve(serviceRoot);
  return {
    descriptorPath: path.join(root, `${service}.descriptor.json`),
    declarationPath: path.join(root, `${service}.json`),
  };
}

async function writeIfChanged(target: string, value: unknown): Promise<void> {
  const bytes = `${JSON.stringify(value, null, 2)}\n`;
  if ((await readTextOrNull(target)) === bytes) return;
  await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
  await writeFileAtomic(target, bytes, { mode: 0o644 });
}

async function journal(
  profile: HostAppsProfile,
  entry: Record<string, string | number>,
): Promise<void> {
  const file = path.join(profile.stateRoot, JOURNAL_FILE);
  await mkdirExactMode(path.dirname(file), { mode: 0o755, recursive: true });
  await appendFile(
    file,
    `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
    {
      mode: 0o640,
    },
  );
}

type DeclareWireServiceInput = {
  profile: HostAppsProfile;
  paths: Platform;
  targetRoot: string;
  service: string;
  descriptorFile: string;
  socketPath: string;
  endpointPath: string;
  check: boolean;
  /** How long to wait for the socket to appear, for a service declared as its application starts. */
  waitSocketMs?: number;
  /** Release-owned calls read through the immutable root and verify the preflight digest. */
  descriptorRoot?: string;
  descriptorSha256?: string;
  /** Omitted only by an explicit operator publication. */
  allowedBindings?: readonly WireServiceFence[];
};

/**
 * `--check` looks at the same socket a declaration would wait for, so a service that is not
 * listening yet fails the check; the refusal says so, because the check reads like a dry run that
 * needs nothing from the service.
 */
function explainCheckSocketRefusal(error: unknown): unknown {
  if (!(error instanceof WireServiceSocketRefusal)) return error;
  return new Error(
    `${error.message}; --check needs the service already listening on its private socket (mode 0600, in a directory 0700 that only its owner can enter): start the service, then check`,
    { cause: error },
  );
}

export async function declareWireService(
  input: DeclareWireServiceInput,
): Promise<WireServiceAnswer> {
  if (input.check) return declareUnderLock(input);
  return withWireServiceLock(input.profile.stateRoot, input.service, () =>
    declareUnderLock(input),
  );
}

/** Validate policy, immutable descriptor and the current owner before a candidate is stopped/started. */
export function checkWireServicePublication(
  input: Omit<DeclareWireServiceInput, 'check'>,
): Promise<WireServiceAnswer> {
  return declareUnderLock({ ...input, check: true }, false);
}

async function declareUnderLock(
  input: DeclareWireServiceInput,
  requireSocket = true,
): Promise<WireServiceAnswer> {
  const policy = declared(input.profile);
  if (!policy)
    return {
      schema: 'node-wire-service/v1',
      status: 'not-declared',
      detail:
        'this node profile declares no wireServices, so it admits no application service',
    };
  const descriptor = await readWireDescriptor(input.descriptorFile, input.descriptorRoot);
  if (
    input.descriptorSha256 !== undefined &&
    canonicalDigest(descriptor) !== input.descriptorSha256
  )
    throw new Error('wire-service-descriptor-changed');
  const files = wireServiceFiles(input.paths.serviceRoot, input.service);
  if (input.allowedBindings !== undefined)
    await assertWireServiceFence({
      service: input.service,
      ...files,
      allowed: input.allowedBindings,
    });
  const declaration = wireServiceDeclaration({
    profile: policy,
    descriptor,
    service: input.service,
    descriptorPath: files.descriptorPath,
    socketPath: input.socketPath,
    endpointPath: input.endpointPath,
  });
  if (requireSocket)
    await waitForWireSocket(input.socketPath, input.waitSocketMs ?? 0).catch(
      (error: unknown) => {
        throw input.check ? explainCheckSocketRefusal(error) : error;
      },
    );
  const nodeConfigFile = nodeConfigFileIn(input.targetRoot, policy.nodeConfigFile);
  if (input.check)
    return {
      schema: 'node-wire-service/v1',
      status: 'would-publish',
      service: input.service,
      path: files.declarationPath,
      nodeConfigFile,
      callers: declaration.callers.length,
    };
  const published = await publishNodeServiceDeclaration({
    descriptor,
    descriptorPath: files.descriptorPath,
    declaration,
    declarationPath: files.declarationPath,
    writeJson: writeIfChanged,
    register: (declarationPath) =>
      registerNodeObservationDeclaration({ nodeConfigFile, declarationPath }),
  });
  await journal(input.profile, {
    action: 'declare',
    service: input.service,
    sha256: published.sha256,
    callers: published.callers,
    listing: published.listing,
  });
  return { schema: 'node-wire-service/v1', status: 'published', ...published };
}

/**
 * Take the service out of the wire configuration first, then delete its files: a listing that outlives
 * its declaration is a refusal on the agent's next reload, and the reverse order cannot leave one.
 */
type WithdrawWireServiceInput = {
  profile: HostAppsProfile;
  paths: Platform;
  targetRoot: string;
  service: string;
  check: boolean;
  expectedBinding?: WireServiceFence;
};

export async function withdrawWireService(
  input: WithdrawWireServiceInput,
): Promise<WireServiceAnswer> {
  if (input.check) return withdrawUnderLock(input);
  return withWireServiceLock(input.profile.stateRoot, input.service, () =>
    withdrawUnderLock(input),
  );
}

async function withdrawUnderLock(
  input: WithdrawWireServiceInput,
): Promise<WireServiceAnswer> {
  const policy = declared(input.profile);
  if (!policy)
    return {
      schema: 'node-wire-service/v1',
      status: 'not-declared',
      detail:
        'this node profile declares no wireServices, so it admits no application service',
    };
  wireServicePolicyFor(policy, input.service);
  const files = wireServiceFiles(input.paths.serviceRoot, input.service);
  if (input.expectedBinding)
    await assertWireServiceFence({
      service: input.service,
      ...files,
      allowed: [input.expectedBinding],
    });
  const nodeConfigFile = nodeConfigFileIn(input.targetRoot, policy.nodeConfigFile);
  if (input.check) {
    const published = (await lstatOrNull(files.declarationPath)) !== null;
    return {
      schema: 'node-wire-service/v1',
      status: published ? 'would-withdraw' : 'not-published',
      service: input.service,
      path: files.declarationPath,
    };
  }
  const unlisted = await unregisterNodeServiceDeclaration({
    nodeConfigFile,
    declarationPath: files.declarationPath,
  });
  const present = await Promise.all(
    [files.declarationPath, files.descriptorPath].map(
      async (file) => (await lstatOrNull(file)) !== null,
    ),
  );
  await rm(files.declarationPath, { force: true });
  await rm(files.descriptorPath, { force: true });
  const withdrawn = unlisted.status === 'unlisted' || present.some(Boolean);
  await journal(input.profile, {
    action: 'withdraw',
    service: input.service,
    result: withdrawn ? 'withdrawn' : 'not-published',
  });
  return {
    schema: 'node-wire-service/v1',
    status: withdrawn ? 'withdrawn' : 'not-published',
    service: input.service,
    path: files.declarationPath,
  };
}
