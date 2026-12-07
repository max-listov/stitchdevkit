import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { CanonicalRelativePosixPathSchema, RelativePathSchema } from './paths.ts';
import { RuntimeOsIdentitySchema } from './runtime-os-identity.ts';
import { StopExitPolicySchema } from './stop-exit-policy.ts';
import { StopTimeoutMsSchema } from './stop-timeout.ts';
import { WireServiceRequestSchema } from './wire-service-contract.ts';

const ENVIRONMENT_NAME = z.string().regex(/^[A-Z][A-Z0-9_]*$/);

export const ProcessRestartPolicySchema = z.strictObject({
  maxMemoryBytes: z.number().int().positive().optional(),
  minUptimeMs: z.number().int().nonnegative().optional(),
  maxRestarts: z.number().int().nonnegative().optional(),
  backoffMs: z.number().int().positive().optional(),
});
export type ProcessRestartPolicy = z.infer<typeof ProcessRestartPolicySchema>;

export const CanonicalProcessLogsSchema = z.strictObject({
  out: CanonicalRelativePosixPathSchema,
  error: CanonicalRelativePosixPathSchema,
  combined: CanonicalRelativePosixPathSchema,
});
export type CanonicalProcessLogs = z.infer<typeof CanonicalProcessLogsSchema>;

export const ReleaseProcessSchema = z.object({
  name: z.string().min(1),
  /** Exact child credentials, sealed in the runtime generation and retained by recovery. */
  osIdentity: RuntimeOsIdentitySchema.optional(),
  /** Services owned by this exact PM2 generation; callers remain node policy. */
  wireServices: z.array(WireServiceRequestSchema).min(1).max(16).optional(),
  /** Services that must remain available while this process drains. */
  dependsOn: z.array(z.string().min(1)).max(256).optional(),
  cwd: RelativePathSchema,
  executable: RelativePathSchema,
  /** Explicit absolute interpreter for a script; absent means a native executable. */
  interpreter: AbsolutePathSchema.optional(),
  outputs: z.array(RelativePathSchema).min(1),
  runtimeStatePaths: z.array(RelativePathSchema).default([]),
  stateRootEnv: z.array(z.string().min(1)),
  /** Explicit existing state paths; immutable code adoption must not relocate mutable data. */
  statePathsEnv: z
    .record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), AbsolutePathSchema)
    .default({}),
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
  portEnv: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).default([]),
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
   * PM2 receives it as `kill_timeout`; a systemd unit states its own boundary as
   * `boot.stopTimeoutMs` and does not read this one. Absent means the supervisor's own default,
   * which for PM2 is 1600 ms: a process that drains work on a signal and needs
   * longer states its drain window here, because the definition is generated from
   * this declaration and a consumer file can no longer carry it. It is part of the
   * generation, so a process that does not declare it keeps the digest it had.
   */
  stopTimeoutMs: StopTimeoutMsSchema.optional(),
  /** Admissible completion codes for this runtime's signal handlers; exit0 remains implicit. */
  stopExitPolicy: StopExitPolicySchema.optional(),
  /**
   * The external resource only one consumer may hold at a time: a bot's polling session, a
   * single-writer lock, a licence seat.
   *
   * A process that declares one is replaced only after its predecessor is proven gone. The stop is
   * verified against the declared `stopExitPolicy` and read back, never assumed from a deleted name,
   * and no generation starts beside it, so a zero-downtime handoff is refused for it. The name is for
   * the people and the receipts that read the declaration: two processes of one project cannot
   * hold the same one.
   */
  exclusiveResource: z
    .string()
    .regex(/^[a-z0-9][a-z0-9:._-]{0,63}$/)
    .optional(),
  /**
   * Fixed values this process reads, such as `NODE_ENV`. They are part of the generation and its
   * digest and the binding carries them with the values written here, so they hold only what may
   * stand in source: a secret belongs in the node's environment file. A name the engine, a port,
   * a state path or the database binding already owns is refused.
   */
  environment: z.record(ENVIRONMENT_NAME, z.string()).optional(),
  /** Arguments of the declared `interpreter` before the entry point, such as `--bun`. */
  interpreterArgs: z.array(z.string()).max(256).optional(),
  /**
   * When PM2 restarts the process on its own: at a resident memory in bytes, how long a start
   * must stay up to count as one, how many unstable starts it accepts and the first delay of its
   * exponential backoff. Units are the ones PM2 reports, so the definition check compares them
   * as they are. Absent fields keep PM2's own behaviour; a systemd unit states its own policy.
   */
  restart: ProcessRestartPolicySchema.optional(),
  logs: z.object({
    out: RelativePathSchema,
    error: RelativePathSchema,
    combined: RelativePathSchema,
  }),
});
