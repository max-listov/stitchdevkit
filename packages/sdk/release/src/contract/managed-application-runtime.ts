import { z } from 'zod';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { BuildResourceLimitsSchema } from '../build/build-resource-limits.ts';
import { ApplicationRuntimeSnapshotSchema } from './application-snapshot-protocol.ts';
import { ManagedLogLifecycleSchema } from './managed-log-lifecycle.ts';
import { ReleaseObservationIdentitySchema } from './observation.ts';
import { RelativePathSchema } from './paths.ts';

const IdentifierSchema = z.string().regex(/^[a-z0-9-]+$/);
const PackageScriptSchema = z.string().regex(/^[a-zA-Z0-9:_-]+$/);

export const ManagedApplicationRuntimeBindingSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('pm2'),
    targetId: IdentifierSchema,
    processName: z.string().min(1),
  }),
  z.strictObject({
    mode: z.literal('systemd'),
    targetId: IdentifierSchema,
  }),
]);

export const ManagedApplicationShutdownBudgetSchema = z.strictObject({
  gracePeriodMs: z.number().int().positive().max(300_000),
  forceTimeoutMs: z.number().int().positive().max(300_000),
});
export type ManagedApplicationShutdownBudget = z.infer<
  typeof ManagedApplicationShutdownBudgetSchema
>;

export const ManagedApplicationRuntimeDeclarationSchema = z
  .strictObject({
    schema: z.literal('managed-application-runtime-declaration/v1'),
    applicationId: IdentifierSchema,
    componentId: IdentifierSchema,
    processName: z.string().min(1),
    packageRoot: RelativePathSchema,
    entrypoint: RelativePathSchema,
    artifactPaths: z.array(RelativePathSchema).min(1),
    inputs: z.array(z.string().min(1)).min(1),
    scripts: z.strictObject({
      check: PackageScriptSchema,
      test: PackageScriptSchema,
      lifecycle: PackageScriptSchema,
      build: PackageScriptSchema,
    }),
    /**
     * What this application's own commands need, so the node does not have to
     * reserve for them what its heaviest build would need.
     *
     * A node admits a build only while it can still keep its serving reserve, and
     * a command that declares nothing is admitted against the node's default
     * class. For a managed application that meant every gate and every build of
     * every application asked for the node ceiling: measured on a busy node, a
     * bundle of 1.11 MB was refused a release because 5700 MiB were not free,
     * while the command that would have run peaks at 70 MiB. Narrowing never
     * touches the serving reserve — it changes only what the command asks for
     * itself — and a number above the node's class is refused by name.
     */
    resourceLimits: z
      .strictObject({
        gates: BuildResourceLimitsSchema.optional(),
        builds: BuildResourceLimitsSchema.optional(),
      })
      .optional(),
    /**
     * Where the application's check, lifecycle and test gates run.
     *
     * `target` (absent) keeps them beside the candidate on the node. `source`
     * promises their verdict depends only on the committed tree and toolchain, so
     * a direct release runs them once in a fresh exact-SHA clone on the operator
     * bench while the node prepares, and the node does not run them again. On a
     * small application those gates were most of the release: 28–38 s of a 39–58 s
     * node run, queued behind the node's single build slot after the operator had
     * already run the same checks.
     */
    gateExecution: z.enum(['source', 'target']).optional(),
    readinessProbeId: IdentifierSchema,
    /**
     * Every role this application runs, named in the passport a running process
     * reads.
     *
     * The fields above describe one role — the one the passport is primarily
     * about — and that was the whole vocabulary until an application was allowed
     * to have several. Without this list a second role could learn nothing about
     * itself from the file the engine wrote for it. Empty means the single role
     * the fields above already describe, so every passport written before this
     * keeps its exact meaning.
     */
    roles: z
      .array(
        z.strictObject({
          id: IdentifierSchema,
          processName: z.string().min(1),
          entrypoint: RelativePathSchema,
          portEnvironmentName: z
            .string()
            .regex(/^[A-Z][A-Z0-9_]*$/)
            .optional(),
          unit: z
            .string()
            .regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/)
            .optional(),
        }),
      )
      .default([]),
    stateExporter: z
      .enum(['stitchkit-application-snapshot/v1', 'stitchkit-managed-server/v1'])
      .optional(),
    shutdown: ManagedApplicationShutdownBudgetSchema,
    logLifecycle: ManagedLogLifecycleSchema.optional(),
    runtime: ManagedApplicationRuntimeBindingSchema,
  })
  .superRefine((value, context) => {
    if (
      !value.artifactPaths.some(
        (artifactPath) =>
          value.entrypoint === artifactPath ||
          value.entrypoint.startsWith(`${artifactPath}/`),
      )
    ) {
      context.addIssue({
        code: 'custom',
        path: ['entrypoint'],
        message:
          'managed-application-runtime entrypoint must belong to a declared artifact path',
      });
    }
    if (new Set(value.artifactPaths).size !== value.artifactPaths.length) {
      context.addIssue({
        code: 'custom',
        path: ['artifactPaths'],
        message: 'managed-application-runtime artifact paths must be unique',
      });
    }
  });

/** The passport a release is sealed with. */
export const ManagedApplicationRuntimePassportSchema = z.strictObject({
  schema: z.literal('managed-application-runtime-passport/v2'),
  identity: ReleaseObservationIdentitySchema,
  releaseSha: GitShaSchema,
  declaration: ManagedApplicationRuntimeDeclarationSchema,
  declarationSha256: Sha256HexSchema,
});

/** Whether the declaration is the one the passport's recorded digest names. */
export function passportMatchesItsSeal(
  passport: ManagedApplicationRuntimePassport,
): boolean {
  return canonicalDigestPure(passport.declaration) === passport.declarationSha256;
}

/** The digest other records bind a passport by. */
export function passportDigest(passport: ManagedApplicationRuntimePassport): string {
  return canonicalDigestPure(passport);
}

const ManagedApplicationRuntimeTargetIdentitySchema =
  ReleaseObservationIdentitySchema.extend({
    targetId: IdentifierSchema,
  }).strict();

export const ManagedApplicationRuntimeShutdownStatusSchema = z.strictObject({
  state: z.enum([
    'clean',
    'closing-realtime',
    'draining-http',
    'forced',
    'running',
    'stopping-runtime',
  ]),
  acceptedRequests: z.number().int().nonnegative(),
  completedRequests: z.number().int().nonnegative(),
  pendingRequests: z.number().int().nonnegative(),
  pendingWebSockets: z.number().int().nonnegative(),
});

export const ManagedApplicationRuntimeServerStateSchema = z.strictObject({
  schema: z.literal('managed-application-runtime-server-state/v1'),
  identity: ManagedApplicationRuntimeTargetIdentitySchema,
  applicationId: IdentifierSchema,
  releaseSha: GitShaSchema,
  declarationSha256: Sha256HexSchema,
  reportedAt: UtcInstantSchema,
  readiness: z.enum(['ready', 'not-ready', 'unknown']),
  lifecycle: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('observed'),
      value: ManagedApplicationRuntimeShutdownStatusSchema,
    }),
    z.strictObject({
      status: z.literal('unknown'),
      reason: z.enum(['not-exported', 'unavailable']),
    }),
  ]),
});

export const ManagedApplicationRuntimeSnapshotStateSchema = z
  .strictObject({
    schema: z.literal('managed-application-runtime-snapshot-state/v1'),
    identity: ManagedApplicationRuntimeTargetIdentitySchema,
    applicationId: IdentifierSchema,
    releaseSha: GitShaSchema,
    declarationSha256: Sha256HexSchema,
    reportedAt: UtcInstantSchema,
    snapshot: ApplicationRuntimeSnapshotSchema,
  })
  .superRefine((value, context) => {
    if (value.snapshot.id !== value.applicationId) {
      context.addIssue({
        code: 'custom',
        path: ['snapshot', 'id'],
        message: 'application snapshot id must match the declared application id',
      });
    }
  });

export const ManagedApplicationRuntimeObservedStateSchema = z.discriminatedUnion(
  'schema',
  [
    ManagedApplicationRuntimeServerStateSchema,
    ManagedApplicationRuntimeSnapshotStateSchema,
  ],
);

export const ManagedApplicationRuntimeProjectionSchema = z.strictObject({
  schema: z.literal('managed-application-runtime-projection/v1'),
  applicationId: IdentifierSchema,
  runtimeMode: z.enum(['pm2', 'systemd']),
  passportSha256: Sha256HexSchema,
  state: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('observed'),
      value: ManagedApplicationRuntimeObservedStateSchema,
    }),
    z.strictObject({
      status: z.literal('unknown'),
      reason: z.enum([
        'not-declared',
        'missing',
        'invalid',
        'oversized',
        'identity-mismatch',
        'unavailable',
      ]),
    }),
  ]),
});

export type ManagedApplicationRuntimeDeclaration = z.infer<
  typeof ManagedApplicationRuntimeDeclarationSchema
>;
export type ManagedApplicationRuntimePassport = z.infer<
  typeof ManagedApplicationRuntimePassportSchema
>;
export type ManagedApplicationRuntimeSnapshotState = z.infer<
  typeof ManagedApplicationRuntimeSnapshotStateSchema
>;
export type ManagedApplicationRuntimeShutdownStatus = z.infer<
  typeof ManagedApplicationRuntimeShutdownStatusSchema
>;
export type ManagedApplicationRuntimeProjection = z.infer<
  typeof ManagedApplicationRuntimeProjectionSchema
>;
