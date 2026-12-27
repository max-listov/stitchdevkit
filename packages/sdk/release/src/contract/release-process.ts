import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { CanonicalRelativePosixPathSchema, RelativePathSchema } from './paths.ts';
import { EnvironmentNameSchema } from './primitives.ts';
import { RuntimeOsIdentitySchema } from './runtime-os-identity.ts';
import { SingleInstanceSchema } from './single-instance.ts';
import { StatePathSchema } from './state-path.ts';
import { StopTimeoutMsSchema } from './stop-timeout.ts';
import { WireServiceRequestSchema } from './wire-service-contract.ts';

export const CanonicalProcessLogsSchema = z.strictObject({
  out: CanonicalRelativePosixPathSchema,
  error: CanonicalRelativePosixPathSchema,
  combined: CanonicalRelativePosixPathSchema,
});
export type CanonicalProcessLogs = z.infer<typeof CanonicalProcessLogsSchema>;

export const ReleaseProcessSchema = z.strictObject({
  name: z.string().min(1),
  /** Exact child credentials, sealed in the runtime generation and retained by recovery. */
  osIdentity: RuntimeOsIdentitySchema.optional(),
  /** Services owned by this exact process generation; callers remain node policy. */
  wireServices: z.array(WireServiceRequestSchema).min(1).max(16).optional(),
  /** Services that must remain available while this process drains. */
  dependsOn: z.array(z.string().min(1)).max(256).optional(),
  cwd: RelativePathSchema,
  executable: RelativePathSchema,
  /** Explicit absolute interpreter for a script; absent means a native executable. */
  interpreter: AbsolutePathSchema.optional(),
  outputs: z.array(RelativePathSchema).min(1),
  runtimeStatePaths: z.array(RelativePathSchema).default([]),
  /**
   * Directories inside `outputs` whose files the previous build keeps serving through the next
   * one (`docs/architecture/managed-application-runtime.md`, "Assets of the previous build").
   *
   * A page loaded before a release asks for the assets of the build it was rendered by. When a
   * release builds the output again, the files the serving release's own build held there and the
   * new build lacks are copied into the candidate, before its output trees are hashed, and listed
   * in `<directory>.previous-build.json`; the release after it takes only that build's own files,
   * so an asset lives one build longer, never a chain of them.
   */
  previousBuildAssets: z.array(RelativePathSchema).optional(),
  stateRootEnv: z.array(z.string().min(1)),
  /** Explicit existing state paths; immutable code adoption must not relocate mutable data. */
  statePathsEnv: z.record(EnvironmentNameSchema, StatePathSchema).default({}),
  /**
   * The names this process reads its listening port from.
   *
   * Declared beside `stateRootEnv` and for the same reason: the node issues the
   * value, and a binding environment carries only names the repository named.
   * Without this the node reserved a port, filed ownership of it, and handed the
   * process nothing — so the registry claimed one port while the role listened
   * on whatever its own configuration said. Everything succeeded and the answer
   * was wrong, which is the expensive shape of failure.
   *
   * An empty list is a complete answer: a queue, a bot or a scheduler reads no
   * port because it opens none.
   */
  portEnv: z.array(EnvironmentNameSchema).default([]),
  /**
   * Arguments the built entry point is started with.
   *
   * Absent means none, which is what every process declared before this meant.
   * It exists because a process was a *file* and nothing else: `executable` is
   * a path inside the release and there was nowhere to put an argument, so a
   * deployment that starts differently — a development one running a watch
   * server — could not be expressed at all.
   */
  args: z.array(z.string()).optional(),
  /**
   * How long the supervisor waits for this process to exit after it signals it.
   *
   * A systemd unit states its own boundary as `boot.stopTimeoutMs` (`TimeoutStopSec`).
   */
  stopTimeoutMs: StopTimeoutMsSchema.optional(),
  /**
   * The external resource only one consumer may hold at a time: a bot's polling session, a
   * single-writer lock, a licence seat.
   *
   * A process that declares one is replaced only after its predecessor is proven gone,
   * and no generation starts beside it, so a zero-downtime handoff is refused for it. The name is for
   * the people and the receipts that read the declaration: two processes of one project cannot
   * hold the same one.
   */
  exclusiveResource: z
    .string()
    .regex(/^[a-z0-9][a-z0-9:._-]{0,63}$/)
    .optional(),
  /**
   * Declares that this process cannot run two instances at once (for example a stateful HTTP
   * server or single-writer store). Behind the node's traffic switch, a release pauses incoming
   * requests, restarts the unit in place, checks health, and resumes instead of starting a
   * standby instance.
   */
  singleInstance: SingleInstanceSchema.optional(),
  /**
   * Fixed values this process reads, such as `NODE_ENV`. They are part of the generation and its
   * digest and the binding carries them with the values written here, so they hold only what may
   * stand in source: a secret belongs in the node's environment file. A name the engine, a port,
   * a state path or the database binding already owns is refused.
   */
  environment: z.record(EnvironmentNameSchema, z.string()).optional(),
  logs: z.strictObject({
    out: RelativePathSchema,
    error: RelativePathSchema,
    combined: RelativePathSchema,
  }),
});
