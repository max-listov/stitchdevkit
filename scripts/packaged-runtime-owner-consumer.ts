import { readdir, readFile, stat } from 'node:fs/promises';
import { type IncomingMessage, request } from 'node:http';
import { dirname } from 'node:path';
import { isMissing } from 'stitchdevkit';
import {
  createRuntimeOwnerWireClient,
  type RuntimeDefinition,
} from 'stitchdevkit/release';

const target = 'runtime-owner-smoke';
const terminal = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'unknown']);

function requiredEnvironment(name: string): string {
  const value = Bun.env[name];
  if (!value) throw new Error(`packaged runtime owner smoke requires ${name}`);
  return value;
}

const nodeBinary = requiredEnvironment('DEVKIT_SMOKE_NODE_BINARY');
const hostRoot = requiredEnvironment('DEVKIT_SMOKE_HOST_ROOT');
const workRoot = requiredEnvironment('DEVKIT_SMOKE_WORK_ROOT');
const ownerSocket = requiredEnvironment('DEVKIT_SMOKE_OWNER_SOCKET');
const residentSocket = requiredEnvironment('DEVKIT_SMOKE_RESIDENT_SOCKET');
const observationSocket = requiredEnvironment('DEVKIT_SMOKE_OBSERVATION_SOCKET');
/*
 * macOS owns processes through launchd and the node offers no `process` adapter
 * there, so a Linux-shaped target is refused before any effect. When the fixture
 * bootstraps a throwaway LaunchAgent it passes its label here, and the smoke
 * drives that instead of inventing a process.
 */
const launchdLabel = Bun.env.DEVKIT_SMOKE_LAUNCHD_LABEL ?? null;
const launchdUid = Bun.env.DEVKIT_SMOKE_LAUNCHD_UID ?? null;

/** The throwaway LaunchAgent target, or nothing when this node is not Darwin. */
function launchdTarget(
  label: string | null,
  uid: string | null,
): RuntimeDefinition['actions'][number]['target'] | null {
  if (label === null) return null;
  return { kind: 'launchd', domain: 'gui', osUid: Number(uid), label };
}

function ingressPayload(input: {
  service: string;
  revision?: string;
  operation: string;
  payload: string;
}): string {
  return JSON.stringify({
    v: 1,
    id: crypto.randomUUID(),
    caller: 'packaged-smoke',
    service: input.service,
    revision: input.revision,
    operation: input.operation,
    payload: input.payload,
  });
}

/** Where a service that never became ready stands: the sockets it has made and what each thread waits in. */
async function whereItStands(pid: number): Promise<string> {
  const said = (read: Promise<string>) =>
    read.then(
      (text) => text.trim(),
      (error: unknown) => (isMissing(error) ? 'absent' : String(error)),
    );
  const made = async (folder: string) =>
    `${folder}: ${await said(readdir(folder).then((names) => names.join(', ') || 'empty'))}`;
  const tasks = `/proc/${pid}/task`;
  // tolerates: a system without /proc, or a service that ended meanwhile; the folders still say how far it came.
  const threads = await readdir(tasks).catch(() => []);
  return [
    ...(await Promise.all(
      [residentSocket, ownerSocket].map((file) => made(dirname(file))),
    )),
    ...(await Promise.all(
      threads.map(async (thread) => {
        const [name, waits] = await Promise.all([
          said(readFile(`${tasks}/${thread}/comm`, 'utf8')),
          said(readFile(`${tasks}/${thread}/wchan`, 'utf8')),
        ]);
        return `thread ${thread} ${name}: ${waits}`;
      }),
    )),
  ].join('\n');
}

async function waitForSocket(file: string, child: ReturnType<typeof Bun.spawn>) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    // tolerates: a socket that is not there yet; the loop polls until its deadline and then reports the service as not ready.
    if ((await stat(file).catch(() => null))?.isSocket()) return;
    if (child.exitCode !== null)
      throw new Error(`packaged resident service exited before ${file} was ready`);
    await Bun.sleep(20);
  }
  throw new Error(
    `packaged resident service did not create ${file}\n${await whereItStands(child.pid)}`,
  );
}

function definition(revision: number, desired: 'running' | 'stopped'): RuntimeDefinition {
  return {
    schema: 'runtime-definition/v1',
    id: target,
    revision,
    label: 'Packaged runtime owner smoke',
    actions: [
      {
        id: 'sleeper',
        target: launchdTarget(launchdLabel, launchdUid) ?? {
          kind: 'process',
          checkoutRoot: workRoot,
          executable: '/usr/bin/sleep',
          args: ['300'],
        },
        role: 'primary',
        ownership: 'owned',
        desired,
        /*
         * The launchd capability offers adapter readiness only; `none` is a
         * Linux `process` affordance and is refused before any effect.
         */
        readiness: launchdLabel
          ? { kind: 'adapter', state: 'running', timeoutMs: 5_000 }
          : { kind: 'none' },
        port: { kind: 'none' },
        envAllowlist: [],
        secretRefs: [],
        environmentBindings: [],
        endpoints: [],
      },
    ],
    edges: [],
    remoteDependencies: [],
    maxParallel: 1,
  };
}

type RuntimeOwnerWire = Parameters<typeof createRuntimeOwnerWireClient>[0]['client'];
type RuntimeOwnerStreamFeed = ReturnType<RuntimeOwnerWire['stream']>;
type RuntimeOwnerStreamItem =
  RuntimeOwnerStreamFeed extends AsyncIterator<infer Item> ? Item : never;
const wireVersion: Awaited<ReturnType<RuntimeOwnerWire['invokeService']>>['v'] = 7;

const directIngress: RuntimeOwnerWire = {
  async invokeService(input, options) {
    const payload = ingressPayload(input);
    const response = await new Promise<{ status: number; payload: string }>(
      (resolve, reject) => {
        const call = request(
          {
            socketPath: ownerSocket,
            path: '/v1/runtime-owner',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            },
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
            incoming.once('end', () =>
              resolve({
                status: incoming.statusCode ?? 500,
                payload: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        const abort = () => call.destroy(new Error('packaged owner call cancelled'));
        options?.signal?.addEventListener('abort', abort, { once: true });
        call.setTimeout(input.timeoutMs, () =>
          call.destroy(new Error('packaged owner call timed out')),
        );
        call.once('error', reject);
        call.once('close', () => options?.signal?.removeEventListener('abort', abort));
        call.end(payload);
      },
    );
    return {
      v: wireVersion,
      traceId: input.traceId ?? crypto.randomUUID(),
      outcome: {
        status: 'response',
        delivery: 'received',
        httpStatus: response.status,
        payload: response.payload,
      },
    };
  },
  stream(input, options) {
    if (!('source' in input) || input.source.kind !== 'service')
      throw new Error('packaged runtime owner smoke accepts only service streams');
    const payload = ingressPayload(input.source);
    let settleIncoming = (_value: IncomingMessage) => {};
    let rejectIncoming = (_error: unknown) => {};
    const incoming = new Promise<IncomingMessage>((resolve, reject) => {
      settleIncoming = resolve;
      rejectIncoming = reject;
    });
    const call = request(
      {
        socketPath: ownerSocket,
        path: '/v1/runtime-owner',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      settleIncoming,
    );
    const abort = () => call.destroy(new Error('packaged owner stream cancelled'));
    options?.signal?.addEventListener('abort', abort, { once: true });
    call.setTimeout(input.timeoutMs ?? 30_000, () =>
      call.destroy(new Error('packaged owner stream timed out')),
    );
    call.once('error', rejectIncoming);
    call.once('close', () => options?.signal?.removeEventListener('abort', abort));
    call.end(payload);
    const iterator = (async function* (): AsyncGenerator<RuntimeOwnerStreamItem> {
      const response = await incoming;
      let sequence = 0;
      for await (const chunk of response) {
        const data = new Uint8Array(chunk);
        sequence += 1;
        yield {
          kind: 'chunk',
          frame: {
            v: wireVersion,
            streamId: '50000000-0000-4000-8000-000000000005',
            from: 'smoke-node',
            seq: sequence,
            channel: 'data',
            encoding: 'base64',
            data: Buffer.from(data).toString('base64'),
            bytes: data.byteLength,
            cursor: null,
          },
          data,
        };
      }
    })();
    const feed: RuntimeOwnerStreamFeed = {
      next: () => iterator.next(),
      async return() {
        call.destroy();
        return { done: true, value: undefined };
      },
      close() {
        call.destroy();
      },
      [Symbol.asyncIterator]: () => feed,
    };
    return feed;
  },
};

const service = Bun.spawn([nodeBinary], {
  stdin: 'ignore',
  stdout: 'pipe',
  stderr: 'pipe',
  env: {
    ...Bun.env,
    DEVKIT_NODE_ROOT: hostRoot,
    DEVKIT_RESIDENT_READ_SOCKET: residentSocket,
    DEVKIT_NODE_OBSERVATION_SOCKET: observationSocket,
    DEVKIT_RUNTIME_OWNER_SOCKET: ownerSocket,
  },
});
const serviceOutput = new Response(service.stdout).text();
const serviceErrors = new Response(service.stderr).text();
const owner = createRuntimeOwnerWireClient({
  client: directIngress,
  target: 'smoke-node',
});

async function settled(operationId: string) {
  /*
   * An adapter-readiness target may legitimately spend its whole readiness
   * budget before settling, and the old five-second window expired first —
   * reporting a healthy operation as stuck. The message names the phase it
   * stopped in, because "did not settle" cannot tell waiting from hanging.
   */
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const operation = await owner.operation(operationId);
    if (operation && terminal.has(operation.status)) return operation;
    await Bun.sleep(50);
  }
  const last = await owner.operation(operationId);
  const phases =
    (last?.phases ?? [])
      .map((phase) => `${phase.actionId ?? '-'}:${phase.phase}`)
      .join(',') || 'none';
  throw new Error(
    `runtime operation ${operationId} did not settle: status=${last?.status ?? 'missing'} phases=${phases}`,
  );
}

async function removeDefinition() {
  const described = await owner.describe(target);
  if (!described.definition) return;
  let selected = described.definition;
  if (selected.actions.some((action) => action.desired !== 'stopped')) {
    const catalog = await owner.list();
    const stopped = definition(selected.revision + 1, 'stopped');
    const updated = await owner.update(catalog.revision, stopped);
    if (updated.status !== 'ok') throw new Error(`cleanup update: ${updated.status}`);
    const plan = await owner.plan(target, stopped.revision);
    if (plan.status !== 'ok') throw new Error(`cleanup plan: ${plan.status}`);
    const accepted = await owner.start(target, stopped.revision, plan.plan.digest);
    if (accepted.status !== 'accepted')
      throw new Error(`cleanup start: ${accepted.status}`);
    await settled(accepted.operation.operationId);
    selected = stopped;
  }
  const catalog = await owner.list();
  const removed = await owner.remove(catalog.revision, target, selected.revision);
  if (removed.status !== 'removed') throw new Error(`cleanup remove: ${removed.status}`);
}

let failure: unknown = null;
try {
  await waitForSocket(ownerSocket, service);
  const capabilities = await owner.capabilities();
  if (capabilities.nodeId !== 'smoke-node') throw new Error('wrong packaged owner node');

  let denied = false;
  try {
    await owner.describe('runtime-owner-denied');
  } catch {
    denied = true;
  }
  if (!denied) throw new Error('an ungranted target reached the packaged owner');
  if ((await owner.list()).definitions.length !== 0)
    throw new Error('denied target changed the packaged owner catalog');

  const before = await owner.list();
  const registered = await owner.register(before.revision, definition(1, 'running'));
  if (registered.status !== 'ok') throw new Error(`register: ${registered.status}`);
  const searched = await owner.search('Packaged runtime owner');
  if (searched.definitions[0]?.id !== target)
    throw new Error('public runtime owner search did not return the registered target');
  const proposed = await owner.propose({
    schema: 'runtime-proposal/v1',
    provenance: 'manual',
    confidence: 1,
    definition: definition(1, 'running'),
  });
  if (proposed.status !== 'review-only')
    throw new Error('public runtime owner propose did not stay review-only');
  const startPlan = await owner.plan(target, 1);
  if (startPlan.status !== 'ok') throw new Error(`start plan: ${startPlan.status}`);
  const start = await owner.start(target, 1, startPlan.plan.digest);
  if (start.status !== 'accepted')
    throw new Error(
      /* The refusal carries the blocking step; printing only the status made a
       * platform-specific block unreadable from the smoke output. */
      `start: ${start.status}${'reason' in start ? ` — ${start.reason}` : ''}`,
    );
  const observation = owner.observe(start.operation.operationId);
  let started = start.operation;
  const observedKinds = new Set<string>();
  for await (const frame of observation.frames) {
    observedKinds.add(frame.kind);
    started = frame.operation;
    if (terminal.has(started.status)) {
      observation.close();
      break;
    }
  }
  if (!observedKinds.has('snapshot') || !observedKinds.has('change'))
    throw new Error(
      `public runtime owner observation missed frames: ${[...observedKinds].join(',')}`,
    );
  if (started.status !== 'succeeded' || started.phases[0]?.phase !== 'ready')
    throw new Error(`start result: ${started.status}/${started.phases[0]?.phase}`);

  const restartCapability = capabilities.operations.find(
    (operation) => operation.id === 'restart',
  );
  /*
   * The fenced-in kind is whichever one this node actually manages; `url-file`
   * stays fenced out everywhere because it has no start or stop to restart.
   */
  const managedKind = launchdLabel ? 'launchd' : 'process';
  if (
    restartCapability?.status !== 'supported' ||
    !restartCapability.targets.includes(managedKind) ||
    restartCapability.targets.includes('url-file')
  )
    throw new Error(
      `runtime owner capabilities do not fence restart by target kind (expected ${managedKind}, got ${restartCapability?.targets.join(',') ?? 'none'})`,
    );
  const restart = await owner.previewRestart(target, (await owner.list()).revision, 1);
  if (restart.status !== 'ok') throw new Error(`restart preview: ${restart.status}`);
  const restarted = await owner.executeRestart(
    target,
    restart.preview.catalogRevision,
    restart.preview.fromDefinitionRevision,
    restart.preview.digest,
  );
  if (restarted.status !== 'accepted') throw new Error(`restart: ${restarted.status}`);
  const restartResult = await settled(restarted.operation.operationId);
  if (restartResult.status !== 'succeeded' || restartResult.phases[0]?.phase !== 'ready')
    throw new Error(
      `restart result: ${restartResult.status}/${restartResult.phases[0]?.phase} ${JSON.stringify(restartResult.phases)}`,
    );

  const transition = await owner.previewTransition(
    target,
    (await owner.list()).revision,
    2,
    'stopped',
  );
  if (transition.status !== 'ok')
    throw new Error(`transition preview: ${transition.status}`);
  const beforeExecute = await owner.describe(target);
  if (beforeExecute.definition?.actions[0]?.desired !== 'running')
    throw new Error('transition preview mutated desired state before confirmation');
  const stop = await owner.executeTransition(
    target,
    transition.preview.catalogRevision,
    transition.preview.fromDefinitionRevision,
    'stopped',
    transition.preview.digest,
  );
  if (stop.status !== 'accepted') throw new Error(`stop: ${stop.status}`);
  const stopped = await settled(stop.operation.operationId);
  if (stopped.status !== 'succeeded' || stopped.phases[0]?.phase !== 'stopped')
    throw new Error(`stop result: ${stopped.status}/${stopped.phases[0]?.phase}`);

  await removeDefinition();
  if ((await owner.describe(target)).definition !== null)
    throw new Error('packaged owner catalog is not clean');
  console.log(
    JSON.stringify({
      status: 'passed',
      nodeId: capabilities.nodeId,
      contractVersion: capabilities.contractVersion,
      deniedTarget: true,
      search: true,
      propose: true,
      transitionPreview: true,
      restart: restartResult.status,
      restartUnsupported: true,
      observe: [...observedKinds],
      start: started.status,
      stop: stopped.status,
      catalogClean: true,
    }),
  );
} catch (error) {
  failure = error;
} finally {
  const cleanupFailure = await removeDefinition().then(
    () => null,
    (error: unknown) => error,
  );
  service.kill('SIGTERM');
  const exitCode = await service.exited;
  const [stdout, stderr] = await Promise.all([serviceOutput, serviceErrors]);
  const retainedSockets: string[] = [];
  for (const socketPath of [ownerSocket, residentSocket, observationSocket]) {
    /* A socket that cannot be inspected is not a socket that is gone: only ENOENT is gone. */
    const retained = await stat(socketPath).then(
      () => true,
      (error: unknown) => {
        if (isMissing(error)) return false;
        throw error;
      },
    );
    if (retained) retainedSockets.push(socketPath);
  }
  if (cleanupFailure !== null && failure === null) failure = cleanupFailure;
  if (exitCode !== 0) {
    failure = new Error(
      `${failure instanceof Error ? `${failure.message}\n` : ''}packaged resident service exited ${exitCode}: ${`${stdout}\n${stderr}`.trim().slice(-2_000)}`,
      failure === null ? undefined : { cause: failure },
    );
  }
  if (retainedSockets.length > 0 && failure === null)
    failure = new Error(
      `packaged resident service retained sockets: ${retainedSockets.join(', ')}`,
    );
}
if (failure !== null) throw failure;
