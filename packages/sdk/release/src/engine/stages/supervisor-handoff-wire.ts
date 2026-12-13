import { AsyncLocalStorage } from 'node:async_hooks';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ServiceDescriptor } from '@stitchwire/client/contracts';
import { z } from 'zod';
import { isMissing, lstatOrNull } from '../../../../src/index.ts';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { withRunScratch } from '../../../../src/run-scratch.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../../host-apps/profile.ts';
import {
  declareWireService,
  withdrawWireService,
} from '../../node/service/wire-service.ts';
import { readWireDescriptor } from '../../node/service/wire-service-fence.ts';
import { wireServiceSocketRoot } from '../../node/service/wire-service-socket.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
import { supervisorHandoffCapture } from './supervisor-handoff.ts';

/**
 * The node a supervisor handoff publishes Wire services on. Production reads the machine's own root;
 * a test that answers the commands the handoff gives the predecessor names its node here, and a test that names none has
 * no node to touch, so its handoff takes back no service.
 */
export const supervisorHandoffWireNode = new AsyncLocalStorage<{
  targetRoot: string;
} | null>();

const DeclarationSchema = z.object({
  binding: z.object({
    service: z.string().min(1),
    descriptorPath: z.string().min(1),
    socketPath: z.string().min(1),
    endpointPath: z.string().min(1),
  }),
});

interface RetiredBinding {
  service: string;
  socketPath: string;
  endpointPath: string;
  descriptor: ServiceDescriptor;
}

/** What the handoff took back from the predecessor, and how to give it back. */
export interface PredecessorWireBindings {
  readonly services: readonly string[];
  /** Publish every taken-back service again on its predecessor's socket; names what could not be. */
  restore(): Promise<string[]>;
}

const NOTHING: PredecessorWireBindings = { services: [], restore: async () => [] };

/** How long a restored predecessor is given to listen again before its service is published. */
const RESTORE_SOCKET_WAIT_MS = 30_000;

function isUnder(file: string, directory: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(file));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function nodeOf(): Promise<{
  targetRoot: string;
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  profile: HostAppsProfile;
} | null> {
  const named = supervisorHandoffWireNode.getStore();
  if (named === null) return null;
  if (named === undefined && supervisorHandoffCapture.getStore()) return null;
  const targetRoot = named?.targetRoot ?? nodeTargetRoot();
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
  if ((await lstatOrNull(paths.profileFile)) === null) return null;
  const profile = await readHostAppsProfile({ profileFile: paths.profileFile });
  return profile.wireServices ? { targetRoot, paths, profile } : null;
}

/**
 * Take back the Wire services the predecessor generation published on its release sockets.
 *
 * A generation before systemd binds a service to a socket of its release, under the deployment's
 * `runtime/wire`; a systemd unit binds it to a socket of the unit, and its declaration replaces only a
 * binding on that same socket. So the first systemd release of an application that serves a service is
 * refused by its own unit (`wire-service-binding-changed`) unless the predecessor's binding is gone. Its
 * processes are stopped by now, so nobody answers on that socket. Only a binding whose socket lies under
 * this deployment's `runtime/wire` is taken, each one fenced by its exact socket and endpoint: another
 * deployment's service is never touched. The descriptor is kept, so a failed activation can publish the
 * service again for the predecessor it returns.
 */
export async function withdrawPredecessorWireBindings(input: {
  stateRoot: string;
}): Promise<PredecessorWireBindings> {
  const node = await nodeOf();
  if (!node) return NOTHING;
  const socketRoot = wireServiceSocketRoot(input.stateRoot);
  const entries = await readdir(node.paths.serviceRoot).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const retired: RetiredBinding[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.json') || entry.endsWith('.descriptor.json')) continue;
    const parsed = DeclarationSchema.safeParse(
      JSON.parse(await Bun.file(path.join(node.paths.serviceRoot, entry)).text()),
    );
    if (!parsed.success || !isUnder(parsed.data.binding.socketPath, socketRoot)) continue;
    const { service, socketPath, endpointPath, descriptorPath } = parsed.data.binding;
    const descriptor = await readWireDescriptor(descriptorPath);
    await withdrawWireService({
      profile: node.profile,
      paths: node.paths,
      targetRoot: node.targetRoot,
      service,
      check: false,
      expectedBinding: { socketPath, endpointPath },
    });
    retired.push({ service, socketPath, endpointPath, descriptor });
  }
  if (retired.length === 0) return NOTHING;
  return {
    services: retired.map(({ service }) => service),
    restore: () => restore(node, retired),
  };
}

async function restore(
  node: NonNullable<Awaited<ReturnType<typeof nodeOf>>>,
  retired: readonly RetiredBinding[],
): Promise<string[]> {
  const refused: string[] = [];
  await withRunScratch({ prefix: 'devkit-handoff-wire' }, async (scratch) => {
    for (const binding of retired) {
      const descriptorFile = path.join(scratch.root, `${retired.indexOf(binding)}.json`);
      await writeFile(descriptorFile, `${JSON.stringify(binding.descriptor)}\n`, {
        mode: 0o600,
      });
      await declareWireService({
        profile: node.profile,
        paths: node.paths,
        targetRoot: node.targetRoot,
        service: binding.service,
        descriptorFile,
        socketPath: binding.socketPath,
        endpointPath: binding.endpointPath,
        check: false,
        waitSocketMs: RESTORE_SOCKET_WAIT_MS,
        /* Only the predecessor's own binding, or none: a service someone else published stays theirs. */
        allowedBindings: [{ socketPath: binding.socketPath }],
      }).catch((cause: unknown) => {
        refused.push(`${binding.service}: ${describeFailure(cause)}`);
      });
    }
  });
  return refused;
}
