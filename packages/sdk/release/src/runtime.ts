import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import type {
  ApplicationRuntimeSnapshot,
  RuntimeApplication,
} from './contract/application-snapshot-protocol.ts';
import { MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH } from './contract/environment.ts';
import {
  type ManagedApplicationRuntimePassport,
  ManagedApplicationRuntimePassportSchema,
} from './contract/managed-application-runtime.ts';
import {
  MANAGED_APPLICATION_RUNTIME_STATE_MAX_BYTES,
  MANAGED_APPLICATION_RUNTIME_STATE_ROOT_RELATIVE_PATH,
} from './managed-application/managed-application-runtime-constants.ts';
import { createManagedApplicationRuntimeSnapshotState } from './managed-application/managed-application-runtime-snapshot-state.ts';
import { readApplicationRuntimeContext } from './runtime/context.ts';
import {
  type ApplicationPublisherCloseBound,
  type ApplicationPublisherFailure,
  type ApplicationPublisherStatus,
  createRuntimeSnapshotDelivery,
} from './runtime/snapshot-delivery.ts';
import { notifySystemdReady } from './runtime/systemd-notify.ts';

// biome-ignore lint/performance/noBarrelFile: The public runtime entry exposes its environment boundary.
export {
  applicationStateRoot,
  RELEASE_STATE_ROOT_ENV,
} from '../../src/application-state-root.ts';
export {
  RELEASE_GATE_HANDOFF_DIR_ENV,
  releaseGateHandoffDir,
} from '../../src/release-gate-handoff.ts';
export { assertApplicationMatchesRelease } from './adapters/managed-application-runtime-identity.ts';
export {
  type ApplicationRuntimeContext,
  readApplicationRuntimeContext,
} from './runtime/context.ts';
export {
  notifySystemdReady,
  type SystemdNotifyOutcome,
} from './runtime/systemd-notify.ts';

type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

/** Readers treat three missed publications as silence, never one unchanged state. */
export const APPLICATION_STATE_HEARTBEAT_INTERVAL_MS = 30_000;

export type {
  ApplicationRuntimeSnapshot,
  RuntimeApplication,
} from './contract/application-snapshot-protocol.ts';
export type {
  ApplicationPublisherCloseBound,
  ApplicationPublisherFailure,
  ApplicationPublisherStatus,
} from './runtime/snapshot-delivery.ts';

export interface ApplicationStatePublisherConfig {
  application: RuntimeApplication;
  environment?: RuntimeEnvironment;
  heartbeatIntervalMs?: number;
  onPublisherError?(failure: ApplicationPublisherFailure): void | Promise<void>;
}

export interface ApplicationStatePublisher {
  start(): Promise<ApplicationPublisherStatus>;
  close(bound?: ApplicationPublisherCloseBound): Promise<ApplicationPublisherStatus>;
  getStatus(): ApplicationPublisherStatus | null;
}

async function readRuntimePassport(
  application: RuntimeApplication,
  environmentInput: RuntimeEnvironment,
): Promise<{ passport: ManagedApplicationRuntimePassport; stateRoot: string }> {
  const context = readApplicationRuntimeContext(environmentInput);
  if (context.status !== 'managed') {
    throw new Error(
      context.status === 'local'
        ? 'application state publisher requires managed runtime identity'
        : `invalid managed runtime identity: ${context.issues.map((issue) => issue.field).join(', ')}`,
    );
  }
  const environment = context.environment;
  const expectedIdentityFile = path.join(
    environment.releaseRoot,
    MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  );
  if (path.resolve(environment.identityFile) !== path.resolve(expectedIdentityFile)) {
    throw new Error('release identity file is outside the engine-owned location');
  }
  const metadata = await lstat(environment.identityFile);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.size > MANAGED_APPLICATION_RUNTIME_STATE_MAX_BYTES
  ) {
    throw new Error('release identity file is not a bounded regular file');
  }
  const [resolvedReleaseRoot, resolvedIdentityFile] = await Promise.all([
    realpath(environment.releaseRoot),
    realpath(environment.identityFile),
  ]);
  if (
    resolvedIdentityFile !==
    path.join(resolvedReleaseRoot, MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH)
  ) {
    throw new Error('release identity file resolves outside the immutable release');
  }
  const passport = ManagedApplicationRuntimePassportSchema.parse(
    JSON.parse(await readFile(resolvedIdentityFile, 'utf8')),
  );
  if (
    passport.releaseSha !== environment.releaseSha ||
    passport.declaration.applicationId !== application.id ||
    passport.declaration.stateExporter !== 'stitchkit-application-snapshot/v1'
  ) {
    throw new Error('release identity does not match the active application process');
  }
  return { passport, stateRoot: environment.stateRoot };
}

async function writeApplicationState(input: {
  stateRoot: string;
  passport: ManagedApplicationRuntimePassport;
  snapshot: ApplicationRuntimeSnapshot;
}): Promise<void> {
  const state = createManagedApplicationRuntimeSnapshotState({
    passport: input.passport,
    snapshot: input.snapshot,
  });
  const bytes = `${JSON.stringify(state)}\n`;
  if (Buffer.byteLength(bytes) > MANAGED_APPLICATION_RUNTIME_STATE_MAX_BYTES) {
    throw new Error('application state exceeds the bounded evidence limit');
  }
  await mkdirExactMode(input.stateRoot, { mode: 0o750, recursive: true });
  const stateRoot = await realpath(input.stateRoot);
  const target = path.join(
    stateRoot,
    MANAGED_APPLICATION_RUNTIME_STATE_ROOT_RELATIVE_PATH,
  );
  const directory = path.dirname(target);
  await mkdirExactMode(directory, { mode: 0o750, recursive: true });
  const resolvedDirectory = await realpath(directory);
  if (!resolvedDirectory.startsWith(`${stateRoot}${path.sep}`)) {
    throw new Error(
      'application state directory resolves outside the runtime state root',
    );
  }
  const existing = await lstatOrNull(target);
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error('application state target is not a regular file');
  }
  await writeFileAtomic(path.join(resolvedDirectory, path.basename(target)), bytes, {
    mode: 0o640,
    durability: 'directory',
  });
}

export function createApplicationStatePublisher(
  config: ApplicationStatePublisherConfig,
): ApplicationStatePublisher {
  const heartbeatIntervalMs = z
    .number()
    .int()
    .min(10)
    .max(60_000)
    .parse(config.heartbeatIntervalMs ?? APPLICATION_STATE_HEARTBEAT_INTERVAL_MS);
  let delivery: ReturnType<typeof createRuntimeSnapshotDelivery> | undefined;
  let starting: Promise<ApplicationPublisherStatus> | undefined;
  let closed = false;
  return {
    start() {
      starting ??= (async () => {
        if (closed) throw new Error('application-state-publisher-already-closed');
        const runtime = await readRuntimePassport(
          config.application,
          config.environment ?? Bun.env,
        );
        if (closed) throw new Error('application-state-publisher-already-closed');
        delivery = createRuntimeSnapshotDelivery({
          application: config.application,
          heartbeatIntervalMs,
          closeTimeoutMs: runtime.passport.declaration.shutdown.forceTimeoutMs,
          write: (snapshot) => writeApplicationState({ ...runtime, snapshot }),
          ...(config.onPublisherError && { onError: config.onPublisherError }),
        });
        return delivery.start();
      })();
      return starting;
    },
    async close(bound) {
      closed = true;
      // Closing never waits for first delivery or an in-progress initialization.
      if (!delivery) throw new Error('application-state-publisher-not-started');
      return delivery.close(bound);
    },
    getStatus() {
      return delivery?.getStatus() ?? null;
    },
  };
}

export interface ReleasedApplication {
  /** `managed` when the node started this process as a release, `local` otherwise. */
  readonly mode: 'managed' | 'local';
  /** Publishes the first state; a refusal here is a startup failure and is thrown. */
  start(): Promise<void>;
  /** Publishes the last state and stops; never throws, it runs on the way out. */
  close(): Promise<void>;
  /**
   * Says the application is ready to serve. Under a unit that waits for the handshake
   * (`handshake` on a release's role or a DEV stand's) this is the `READY=1` systemd counts the
   * start by, sent in either mode wherever `NOTIFY_SOCKET` is named, and a message that cannot be
   * sent is thrown; where no socket is named nothing waits for it and nothing is sent.
   */
  ready(): Promise<void>;
}

/**
 * The one call that ties a running application to the release that started it.
 *
 * Every managed application used to carry the same thirty lines: a copy of the
 * `DEVKIT_RELEASE_*` schema, a publisher created only when the release SHA was
 * present, started before the application and closed on two different paths.
 * One application left them out and was restarted in a loop on its first
 * managed release, because nothing it published said it was alive. The
 * environment is read here, where the engine that writes it lives; outside a
 * release this does nothing and says so through `mode`.
 */
export function bindReleasedApplication(
  application: RuntimeApplication,
  options: {
    environment?: RuntimeEnvironment;
    /** A publication that failed after start, or a close that could not finish. */
    onError(error: unknown): void;
  },
): ReleasedApplication {
  const environment = options.environment ?? Bun.env;
  const context = readApplicationRuntimeContext(environment);
  if (context.status === 'invalid') {
    throw new Error(
      `release identity is incomplete: ${context.issues.map((issue) => issue.field).join(', ')}`,
    );
  }
  /*
   * The handshake does not depend on the release: a DEV stand's unit or any `Type=notify` unit
   * names its socket, and the message goes wherever a socket is named.
   */
  const ready = async () => {
    const outcome = await notifySystemdReady(environment);
    if (outcome.status === 'failed')
      throw new Error(`systemd-readiness-not-sent: ${outcome.reason}`);
  };
  if (context.status === 'local') {
    return { mode: 'local', async start() {}, async close() {}, ready };
  }
  const reportError = (error: unknown): void => {
    try {
      // tolerates: rejected diagnostics cannot replace the original publication error or interrupt shutdown.
      void Promise.resolve(options.onError(error)).catch(() => undefined);
    } catch {
      // tolerates: a synchronous diagnostic failure cannot replace the original publication error.
    }
  };
  const publisher = createApplicationStatePublisher({
    application,
    environment,
    onPublisherError: ({ error }) => reportError(error),
  });
  return {
    mode: 'managed',
    async start() {
      await publisher.start();
    },
    ready,
    async close() {
      await publisher.close().then(
        (status) => {
          if (status.inFlight || status.pending)
            reportError(new Error('application-state-publisher-close-incomplete'));
        },
        (error: unknown) => reportError(error),
      );
    },
  };
}
