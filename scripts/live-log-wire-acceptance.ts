#!/usr/bin/env bun

import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  writeReleaseAttempt,
  writeReleaseInvocationPointer,
} from '../packages/sdk/release/src/engine/attempt.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
} from '../packages/sdk/release/src/engine/command.ts';
import { ReleaseAttemptSchema } from '../packages/sdk/release/src/engine/outcome-schema.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../packages/sdk/release/src/engine/stage-log.ts';
import { defaultHostAppsCatalogFile } from '../packages/sdk/release/src/host-apps/catalog.ts';
import { HostAppsCatalogSchema } from '../packages/sdk/release/src/host-apps/contract.ts';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import { appendObservationEvent } from '../packages/sdk/release/src/node/observation/observation-journal.ts';
import { projectLifecycleEventFromAttempt } from '../packages/sdk/release/src/release/lifecycle-events.ts';
import {
  ambientEnvironmentWith,
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import { writeFileExactMode } from '../packages/sdk/src/exact-mode-file.ts';
import { NODE_ROOT_ENVIRONMENT } from '../packages/sdk/src/node-target-root.ts';
import { acquireRunScratch } from '../packages/sdk/src/run-scratch.ts';
import {
  decodeWireFrame,
  judgeFirstStream,
  judgeResumedStream,
  type WireDelivery,
} from './live-log-wire-judgement.ts';

/** One `release-log-follow` stream is a bounded exchange; a stream that outlives it is a failure. */
const WIRE_STREAM_TIMEOUT_MS = 120_000;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileExactMode(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

async function freeLoopbackPort(): Promise<number> {
  const reservation = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('reserved'),
  });
  const port = reservation.port;
  await reservation.stop(true);
  if (port === undefined) throw new Error('Bun did not allocate a loopback port');
  return port;
}

/** One readiness probe answers a one-line status within a second or fails. */
const AGENT_PROBE_TIMEOUT_MS = 5_000;
const AGENT_PROBE_MAX_BYTES = 64 * 1024;

async function waitForAgent(binary: string, socket: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const probe = await runFiniteCommand({
      argv: [binary, 'status', '--json'],
      environment: declaredEnvironment({ ...Bun.env, STITCHWIRE_AGENT_SOCKET: socket }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: AGENT_PROBE_MAX_BYTES } },
      timeoutMs: AGENT_PROBE_TIMEOUT_MS,
    });
    if (
      probe.exitCode === 0 &&
      commandText(probe, 'stdout', { trim: false, invalid: 'replace' }).includes(
        '"connected":true',
      )
    )
      return;
    await Bun.sleep(50);
  }
  throw new Error(`StitchWire agent did not become ready at ${socket}`);
}

async function readWireStream(input: {
  binary: string;
  socket: string;
  request: unknown;
  cursor?: string;
  commandFinished: () => boolean;
}) {
  const command: [string, ...string[]] = [
    input.binary,
    'stream',
    'producer',
    'release-log-follow',
    '--stdin',
    '--json',
    ...(input.cursor ? ['--cursor', input.cursor] : []),
  ];
  const received: WireDelivery[] = [];
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let buffered = '';
  let stderr = '';
  /** Frames are judged as they arrive: `commandFinished` is read at the chunk, not at the end. */
  const accept = (bytes: Uint8Array) => {
    buffered += decoders.stdout.decode(bytes, { stream: true });
    for (;;) {
      const newline = buffered.indexOf('\n');
      if (newline < 0) break;
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (line === '') continue;
      const { frame, payload } = decodeWireFrame(line);
      received.push({ frame, payload, commandFinished: input.commandFinished() });
    }
  };
  const outcome = await runFiniteCommand({
    argv: command,
    environment: ambientEnvironmentWith({ STITCHWIRE_AGENT_SOCKET: input.socket }),
    descendants: 'terminate-after-leader',
    stdin: new TextEncoder().encode(JSON.stringify(input.request)),
    timeoutMs: WIRE_STREAM_TIMEOUT_MS,
    output: {
      stream: (bytes, channel) => {
        if (channel === 'stdout') accept(bytes);
        else stderr += decoders.stderr.decode(bytes, { stream: true });
      },
    },
  });
  if (outcome.exitCode !== 0) {
    throw new Error(
      `Wire stream failed (${outcome.exitCode ?? `signal ${outcome.signal}`}): ${stderr.trim()} ${JSON.stringify(received)}`,
    );
  }
  return received;
}

async function main(): Promise<void> {
  const stitchwire =
    Bun.env.DEVKIT_ACCEPTANCE_STITCHWIRE ?? '/root/.local/bin/stitchwire';
  const nodeBinary =
    Bun.env.DEVKIT_ACCEPTANCE_NODE_BINARY ?? '/usr/local/bin/node-release-log-follow';
  /*
   * Held by the sweeper rather than by a `finally`. This acceptance starts real
   * services and is interrupted by hand more often than it finishes, and a
   * `finally` is the one path an interruption does not take.
   */
  const scratch = await acquireRunScratch({ prefix: 'devkit-live-wire' });
  const root = scratch.root;
  const nodeRoot = path.join(root, 'node-root');
  const runtimeRoot = path.join(root, 'runtime');
  const attemptsRoot = path.join(runtimeRoot, 'state/runtime/attempts');
  const invocationsRoot = path.join(runtimeRoot, 'state/runtime/invocations');
  const wireRoot = path.join(root, 'wire');
  const callerSocket = path.join(wireRoot, 'caller.sock');
  const producerSocket = path.join(wireRoot, 'producer.sock');
  const brokerConfig = path.join(wireRoot, 'broker.json');
  const callerConfig = path.join(wireRoot, 'caller.json');
  const producerConfig = path.join(wireRoot, 'producer.json');
  const tokenCaller = randomUUID().replaceAll('-', '').repeat(2);
  const tokenProducer = randomUUID().replaceAll('-', '').repeat(2);
  const port = await freeLoopbackPort();
  const observation = {
    schemaVersion: 1,
    projectId: 'live-log-acceptance',
    deploymentId: 'primary',
    environment: 'production',
  };
  await mkdir(attemptsRoot, { recursive: true });
  await mkdir(invocationsRoot, { recursive: true });
  const attempt = ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: randomUUID(),
    invocationId: randomUUID(),
    observation,
    command: 'deploy',
    sha: 'a'.repeat(40),
    previousSha: null,
    currentSha: null,
    status: 'running',
    stage: 'build',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    transitionAt: new Date().toISOString(),
    transitionOrdinal: 1,
    failureCount: 0,
    failureKind: null,
    recovery: 'not-needed',
    candidateDigest: null,
    candidateReused: false,
    database: {
      mode: 'skipped-no-impact',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: null,
    gateEvidence: null,
    processActivation: null,
    stages: [],
    cleanup: null,
    freshVerification: null,
    slowestCommands: [],
    gateCaches: [],
    buildCaches: [],
  });
  const stem = `${attempt.sha}-${attempt.attemptId}`;
  const attemptPaths = {
    latest: path.join(runtimeRoot, 'state/last-release-attempt.json'),
    archive: path.join(attemptsRoot, `${stem}.json`),
  };
  await writeReleaseAttempt(attemptPaths, attempt);
  await writeReleaseInvocationPointer(
    path.join(invocationsRoot, `${attempt.invocationId}.json`),
    attempt,
  );
  const event = projectLifecycleEventFromAttempt(attempt);
  if (!event?.payload.liveLogReference) throw new Error('live log reference unavailable');
  await appendObservationEvent(runtimeRoot, event);
  await writeJson(
    defaultHostAppsCatalogFile(nodeRoot),
    HostAppsCatalogSchema.parse({
      schema: 'host-apps-catalog/v1',
      revision: 1,
      deployments: [
        {
          identity: observation,
          runtimeRoot,
          targets: [],
          routes: [],
          releases: [],
          ownedSystemdTargets: [],
          registeredAt: new Date().toISOString(),
        },
      ],
    }),
  );
  const nodePaths = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  await writeJson(nodePaths.profileFile, {
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: 'acceptance-node',
    environment: 'production',
    stateRoot: nodePaths.stateRoot,
  });
  await writeJson(brokerConfig, {
    host: '127.0.0.1',
    port,
    nodes: [
      { id: 'caller', tokenSha256s: [sha256(tokenCaller)] },
      { id: 'producer', tokenSha256s: [sha256(tokenProducer)] },
    ],
    capabilities: {
      caller: [{ operation: 'stream', targets: ['producer'] }],
    },
    auditPath: path.join(wireRoot, 'audit.jsonl'),
  });
  const brokerUrl = `http://127.0.0.1:${port}`;
  await writeJson(callerConfig, {
    nodeId: 'caller',
    brokers: [{ id: 'acceptance', url: brokerUrl, token: tokenCaller }],
    serves: true,
    allow: {},
    streams: {},
    events: { publish: [], subscribe: [] },
    agentSocket: callerSocket,
  });
  await writeJson(producerConfig, {
    nodeId: 'producer',
    brokers: [{ id: 'acceptance', url: brokerUrl, token: tokenProducer }],
    serves: true,
    allow: {},
    streams: {
      'release-log-follow': {
        bin: nodeBinary,
        argv: [],
        callerArgs: { mode: 'none' },
        stdin: { mode: 'text', maxBytes: 16_384 },
        env: { set: { [NODE_ROOT_ENVIRONMENT]: nodeRoot } },
        timeoutMs: 900_000,
        maxBytes: 67_108_864,
        concurrency: 2,
        format: { mode: 'ndjson', stableCursor: true },
      },
    },
    events: { publish: [], subscribe: [] },
    agentSocket: producerSocket,
  });
  const services = [
    Bun.spawn([stitchwire, 'broker', '--config', brokerConfig], {
      stdout: 'ignore',
      stderr: 'pipe',
    }),
    Bun.spawn([stitchwire, 'agent', '--config', callerConfig], {
      stdout: 'ignore',
      stderr: 'pipe',
    }),
    Bun.spawn([stitchwire, 'agent', '--config', producerConfig], {
      stdout: 'ignore',
      stderr: 'pipe',
    }),
  ];
  try {
    await waitForAgent(stitchwire, callerSocket);
    await waitForAgent(stitchwire, producerSocket);
    const log = new StageLog(path.join(attemptsRoot, `${stem}.log.jsonl`), [], {
      invocationId: attempt.invocationId ?? '',
      attemptId: attempt.attemptId,
      sha: attempt.sha,
    });
    activateStageLog(log);
    log.stageStarted('build', 'Build', 1);
    let commandFinished = false;
    const command = runStageCommand({
      command: process.execPath,
      args: [
        '-e',
        "console.log('wire-live-stdout'); await Bun.sleep(900); console.error('wire-live-stderr'); await Bun.sleep(500)",
      ],
      cwd: root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    }).then(() => {
      commandFinished = true;
    });
    const first = await readWireStream({
      binary: stitchwire,
      socket: callerSocket,
      request: {
        reference: event.payload.liveLogReference,
        after: null,
        maxBytes: 16_384,
        maxLines: 100,
        followMs: 500,
        pollMs: 25,
      },
      commandFinished: () => commandFinished,
    });
    const { firstOutput, cursor } = judgeFirstStream(first);
    await command;
    log.stageFinished('build', 1_400);
    await log.flush();
    const finishedAt = new Date().toISOString();
    const terminal = ReleaseAttemptSchema.parse({
      ...attempt,
      status: 'verified',
      finishedAt,
      transitionAt: finishedAt,
      transitionOrdinal: 2,
    });
    await writeReleaseAttempt(attemptPaths, terminal);
    await writeReleaseInvocationPointer(
      path.join(invocationsRoot, `${terminal.invocationId}.json`),
      terminal,
    );
    const resumed = await readWireStream({
      binary: stitchwire,
      socket: callerSocket,
      cursor,
      request: {
        reference: event.payload.liveLogReference,
        after: cursor,
        maxBytes: 16_384,
        maxLines: 100,
        followMs: 3_000,
        pollMs: 25,
      },
      commandFinished: () => commandFinished,
    });
    judgeResumedStream(resumed);
    console.log(
      JSON.stringify({
        status: 'verified',
        wire: path.basename(stitchwire),
        producer: path.basename(nodeBinary),
        reference: event.payload.liveLogReference,
        cursor,
        firstStatus: firstOutput.payload?.status,
        resumedStatus: 'ended',
        stderr: 'preserved',
      }),
    );
  } finally {
    deactivateStageLog();
    for (const service of services.reverse()) service.kill('SIGTERM');
    await Promise.all(services.map((service) => service.exited));
    /* Reported with its path rather than thrown: it must not replace a failure. */
    await scratch.release().catch((error: unknown) => {
      console.error(`live wire scratch cleanup failed: ${String(error)}`);
    });
  }
}

await main();
