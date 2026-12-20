import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ObservationActivationSetIdentitySchema } from '../process/observation-process-activation.ts';
import { ActivationSetIdentitySchema } from '../process/process-binding.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import { ManagedBootProbeSchema } from './boot-probe.ts';
import { ManagedApplicationRuntimePassportSchema } from './managed-application-runtime.ts';
import { ManagedLogLifecycleEvidenceSchema } from './managed-log-lifecycle.ts';
import { ProjectIdSchema, ReleaseObservationIdentitySchema } from './observation.ts';
import { PlacementNotApplicableSchema } from './placement-applicability.ts';
import { isReservedInfrastructureName } from './reserved-names.ts';
import { DeploymentRouteRoleSchema, RuntimeRouteSchema } from './routing.ts';
import { RuntimeCheckReferencesSchema } from './runtime-check-reference.ts';
import { StaticServingSchema } from './static-site-contract.ts';
import { StopTimeoutMsSchema } from './stop-timeout.ts';
import { SystemdManagedPolicySchema } from './systemd-policy.ts';
import { SystemdScheduledRunSchema } from './systemd-schedule.ts';

const RuntimeTargetIdSchema = z
  .string()
  .regex(/^[a-z0-9-]+$/)
  .superRefine((id, context) => {
    /* The node files its own reservations under these names: a target there would read as the node's. */
    if (isReservedInfrastructureName(id))
      context.addIssue({
        code: 'custom',
        message: `target-id-reserved: ${id} is a name DevKit keeps for itself (devkit-standby, stitchdevkit, stitchwire, devkitbuild); rename the target`,
      });
  });
const RuntimeLifecycleSchema = z.enum(['continuous', 'scheduled', 'one-shot']);
const RuntimeCriticalitySchema = z.enum(['critical', 'non-critical']);

/** Exact filename of a systemd service unit; excludes path separators and traversal. */
export const SystemdServiceUnitSchema = z.string().regex(/^[A-Za-z0-9_.@:-]+\.service$/);

/** Exact filename of a systemd timer unit; excludes path separators and traversal. */
export const SystemdTimerUnitSchema = z.string().regex(/^[A-Za-z0-9_.@:-]+\.timer$/);

const ProductionRuntimePolicySchema = z.strictObject({
  mode: z.literal('production'),
  dev: z.literal(false),
  watch: z.literal(false),
  hmr: z.literal(false),
  build: z.literal(false),
  typecheck: z.literal(false),
});

export const RuntimeResourceBudgetSchema = z.strictObject({
  memoryMb: z.number().int().positive(),
  cpuPercent: z.number().positive().max(400),
});

/**
 * Where the operator log slice reads this target's output from.
 *
 * The declaration is not a preference: it names a source somebody else writes,
 * and the slice believes it. Declared `journal` while the unit appended to a
 * file, it returned the four lines systemd logs about a service and none of the
 * lines the service wrote — an empty-looking answer indistinguishable from an
 * application that had nothing to say. So for a target whose unit this engine
 * generates, the value is derived from that unit rather than accepted from the
 * caller, and a caller that declares a different one is refused by name.
 */
export const RuntimeOperatorLogSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('journal'),
    /** Historical journal sources used the host default namespace. */
    namespace: z
      .string()
      .regex(/^devkit-[a-f0-9]{24}$/)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('file'),
    /** Resolved only below the deployment state root, component by component. */
    relativePath: z
      .string()
      .min(1)
      .refine((value) => {
        const parts = value.split('/');
        return (
          !value.startsWith('/') &&
          parts.every((part) => part !== '' && part !== '.' && part !== '..')
        );
      }),
  }),
]);

const RuntimeOperatorBootSchema = z.strictObject({
  unitFragmentSha256: Sha256HexSchema,
  executable: z
    .string()
    .min(1)
    .refine((value) => !value.startsWith('/') && !value.split('/').includes('..')),
  cwd: z
    .string()
    .min(1)
    .refine((value) => !value.startsWith('/') && !value.split('/').includes('..')),
  environmentFile: z
    .string()
    .min(1)
    .refine((value) => !value.startsWith('/') && !value.split('/').includes('..')),
  /** Absolute project environment source; owned binding file remains state-relative. */
  projectEnvironmentFile: z
    .string()
    .min(1)
    .refine((value) => value.startsWith('/'))
    .optional(),
  /** Fixed runtime/interpreter for revision-bound managed units. */
  launcher: z
    .string()
    .min(1)
    .refine((value) => value.startsWith('/'))
    .optional(),
  /** SHA-256 of the node-installed runtime launcher bound to this unit. */
  launcherSha256: Sha256HexSchema.optional(),
  args: z.array(z.string()).optional(),
  /** Exact supervisor stop boundary; historical manifests used the 30s default. */
  stopTimeoutMs: StopTimeoutMsSchema.optional(),
  policy: SystemdManagedPolicySchema.optional(),
  logLifecycle: ManagedLogLifecycleEvidenceSchema.optional(),
  /**
   * Node-owned sockets this unit was granted, as the paths they resolved to.
   *
   * Named `nodeSocketPaths` rather than `nodeSockets` because the declaration
   * already owns that name for something else: there it holds capability
   * names, here it holds what the node answered. One name over two shapes is
   * a map keyed by capability being handed to a reader looking for paths, and
   * the first reader to take the wrong one finds no key and reports the
   * capability as unavailable — which is a long way from what happened.
   * Recorded so the grant is readable from the release's own evidence rather
   * than only from the node's configuration at some later moment.
   */
  nodeSocketPaths: z
    .array(z.string().refine((value) => value.startsWith('/')))
    .optional(),
  /** Node-owned directories this unit was granted, as the paths they resolved to. */
  nodeDirectoryPaths: z
    .array(z.string().refine((value) => value.startsWith('/')))
    .optional(),
  probe: ManagedBootProbeSchema,
});

/**
 * What a scheduled role's release recorded of it: the digests of its service and timer, as the
 * release carries them, and the schedule they run. Derived, like `boot`, never declared.
 */
const RuntimeOperatorScheduleSchema = z.strictObject({
  timer: SystemdTimerUnitSchema,
  unitFragmentSha256: Sha256HexSchema,
  timerFragmentSha256: Sha256HexSchema,
  /** Node-installed launcher bound to this scheduled service unit, when node-managed. */
  launcher: z
    .string()
    .min(1)
    .refine((value) => value.startsWith('/'))
    .optional(),
  /** SHA-256 of the node-installed runtime launcher bound to this scheduled service unit. */
  launcherSha256: Sha256HexSchema.optional(),
  run: SystemdScheduledRunSchema,
});

const RuntimeOperatorMetadataShape = {
  process: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  /**
   * Optional in a declaration and always present in a materialized manifest,
   * exactly like `boot` beneath it: for a target whose unit this engine
   * writes, the source is derived from that unit, and a declaration that
   * states it is a second copy of a fact free to disagree with the first —
   * which is how `journal` came to be declared over a unit appending to a
   * file. A systemd target the engine does not generate has to state it,
   * because then nothing else knows.
   */
  log: RuntimeOperatorLogSchema.optional(),
  boot: RuntimeOperatorBootSchema.optional(),
  /** A scheduled target's units, in place of `boot`, which describes a process that stays up. */
  schedule: RuntimeOperatorScheduleSchema.optional(),
};

const RuntimeOperatorDeclarationSchema = z.strictObject({
  app: ProjectIdSchema,
  ...RuntimeOperatorMetadataShape,
});

/**
 * Declaration-side operator metadata where `app` may be omitted and defaults to `project.id`
 * when the release project is validated or the runtime manifest is sealed.
 */
const DeclaredRuntimeOperatorSchema = z.strictObject({
  app: ProjectIdSchema.optional(),
  ...RuntimeOperatorMetadataShape,
});

const RuntimeTargetCommonSchema = z.object({
  id: RuntimeTargetIdSchema,
  lifecycle: RuntimeLifecycleSchema,
  criticality: RuntimeCriticalitySchema,
  /**
   * The probes that judge this target, and an empty list is an answer.
   *
   * It used to demand at least one, which forced every role to be a listener:
   * a queue worker, a bot or a scheduler had nothing to answer a probe with, so
   * the only way to get one into the manifest was to invent a verdict for it.
   * A target with no probes is verified by activation's own process evidence,
   * which is exactly what it can prove and no more.
   */
  probes: z.array(z.string().min(1)).default([]),
  checks: RuntimeCheckReferencesSchema.optional(),
  resourceBudget: RuntimeResourceBudgetSchema,
});

const DockerRuntimeTargetSchema = RuntimeTargetCommonSchema.extend({
  kind: z.literal('docker'),
  containerName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]+$/),
}).strict();

/*
 * Files a node serves: no process, no supervisor row, no port and so no resource budget. What
 * the target is, is the directory of the release and how it is served.
 */
const StaticRuntimeTargetSchema = RuntimeTargetCommonSchema.omit({ resourceBudget: true })
  .extend({ kind: z.literal('static'), serving: StaticServingSchema })
  .strict();

export const ProductionRuntimeTargetSchema = z.discriminatedUnion('kind', [
  RuntimeTargetCommonSchema.extend({
    kind: z.literal('systemd'),
    unit: SystemdServiceUnitSchema,
    operator: RuntimeOperatorDeclarationSchema.optional(),
  }).strict(),
  DockerRuntimeTargetSchema,
  StaticRuntimeTargetSchema,
]);

const DeclaredProductionRuntimeTargetSchema = z.discriminatedUnion('kind', [
  RuntimeTargetCommonSchema.extend({
    kind: z.literal('systemd'),
    unit: SystemdServiceUnitSchema,
    operator: DeclaredRuntimeOperatorSchema.optional(),
  }).strict(),
  DockerRuntimeTargetSchema,
  StaticRuntimeTargetSchema,
]);

export const ProductionRuntimeManifestDeclarationSchema = z
  .strictObject({
    policy: ProductionRuntimePolicySchema,
    targets: z.array(DeclaredProductionRuntimeTargetSchema).min(1),
    /*
     * Roles, because the repository declares what a route is for and the node
     * supplies where it is. The manifest below carries the filled-in route.
     */
    routes: z.array(DeploymentRouteRoleSchema).default([]),
  })
  .superRefine((value, context) => {
    const targets = new Set(value.targets.map((target) => target.id));
    for (const [index, route] of value.routes.entries()) {
      if (!targets.has(route.targetId)) {
        context.addIssue({
          code: 'custom',
          path: ['routes', index, 'targetId'],
          message: 'route must bind a declared runtime target',
        });
      }
    }
  });

/**
 * Which repository a deployment came out of, as the key that repository declares
 * for itself.
 *
 * The deployment identity is `projectId × deploymentId × environment`, and its
 * `projectId` is the name of the release's project — not a repository. So a
 * consumer showing which processes on which machines belong to which product had
 * to keep a hand-written dictionary from one to the other, plus a second one from
 * process name to project; both were maintained by hand and had already drifted
 * apart, one holding a product the other did not.
 *
 * Opaque and bounded here, exactly as the declaration holds it. The shape is the
 * declaring repository's business — a forge key is `owner/name`, and a repository
 * with no forge still has a name for itself — so this carries what was declared
 * rather than asserting a shape the release did not choose.
 *
 * Optional for one reason: a node reads manifests this engine sealed before the
 * field existed, including the rollback generations it may have to activate. A
 * required field would have made the engine refuse its own history. It is not
 * optional to *write* — a release whose checkout declares no repository is
 * refused by name, in `runtime/manifest.ts`.
 */
export const DeploymentRepositoryKeySchema = z.string().min(1).max(200);

export const ProductionRuntimeManifestSchema = z
  .strictObject({
    schema: z.literal('runtime-manifest/v1'),
    productRelease: ProductPublicationSchema.optional(),
    identity: ReleaseObservationIdentitySchema,
    repositoryId: DeploymentRepositoryKeySchema.optional(),
    releaseSha: GitShaSchema,
    rollbackIdentity: z
      .strictObject({
        releaseSha: GitShaSchema,
      })
      .nullable(),
    policy: ProductionRuntimePolicySchema,
    targets: z.array(ProductionRuntimeTargetSchema).min(1),
    routes: z.array(RuntimeRouteSchema).default([]),
    /**
     * The halves of its placement the application declares absent, with the reasons.
     * Optional: a manifest sealed before the field, or one with nothing absent, has none.
     */
    notApplicable: PlacementNotApplicableSchema.optional(),
    managedApplicationRuntime: ManagedApplicationRuntimePassportSchema.optional(),
  })
  .superRefine((value, context) => {
    if (
      value.productRelease &&
      value.productRelease.release.identity.sha !== value.releaseSha
    ) {
      context.addIssue({
        code: 'custom',
        path: ['productRelease'],
        message: 'product version must describe the manifest release SHA',
      });
    }
    const targets = new Set(value.targets.map((target) => target.id));
    for (const [index, route] of value.routes.entries()) {
      if (!targets.has(route.targetId)) {
        context.addIssue({
          code: 'custom',
          path: ['routes', index, 'targetId'],
          message: 'route must bind a declared runtime target',
        });
      }
    }
  });

const ActiveRuntimeManifestEntryCommonShape = {
  identity: ReleaseObservationIdentitySchema,
  releaseSha: GitShaSchema,
  manifestSha256: Sha256HexSchema,
  activatedAt: UtcInstantSchema,
  rollbackReleaseSha: GitShaSchema.nullable().default(null),
};

export const ActiveRuntimeManifestEntrySchema = z.strictObject({
  ...ActiveRuntimeManifestEntryCommonShape,
  activationSet: ActivationSetIdentitySchema.nullable().default(null),
});

const ReadableActiveRuntimeManifestEntrySchema = z.strictObject({
  ...ActiveRuntimeManifestEntryCommonShape,
  activationSet: ObservationActivationSetIdentitySchema.nullable().default(null),
});

export const RuntimeManifestLifecycleTransitionSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  state: z.enum(['retired', 'decommissioned']),
  releaseSha: GitShaSchema,
  manifestSha256: Sha256HexSchema,
  verifiedBy: z.string().min(1),
  verifiedAt: UtcInstantSchema,
});

function refineActiveRuntimeManifestSet(
  registry: {
    readonly manifests: ReadonlyArray<{ readonly identity: unknown }>;
    readonly transitions: ReadonlyArray<{ readonly identity: unknown }>;
  },
  context: z.RefinementCtx,
): void {
  const active = new Set<string>();
  for (const [index, entry] of registry.manifests.entries()) {
    const key = JSON.stringify(entry.identity);
    if (active.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['manifests', index, 'identity'],
        message: 'active runtime manifest identity must be unique',
      });
    }
    active.add(key);
  }
  const transitioned = new Set<string>();
  for (const [index, transition] of registry.transitions.entries()) {
    const key = JSON.stringify(transition.identity);
    if (transitioned.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['transitions', index, 'identity'],
        message: 'runtime manifest transition identity must be unique',
      });
    }
    if (active.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['transitions', index, 'identity'],
        message: 'runtime manifest identity cannot be active and transitioned',
      });
    }
    transitioned.add(key);
  }
}

export const ActiveRuntimeManifestSetSchema = z
  .strictObject({
    schema: z.literal('active-runtime-manifest-set/v1'),
    manifests: z.array(ActiveRuntimeManifestEntrySchema),
    transitions: z.array(RuntimeManifestLifecycleTransitionSchema).default([]),
  })
  .superRefine(refineActiveRuntimeManifestSet);

/**
 * Forward-compatible read schema for `state/runtime/manifests/active.json`: preserves unknown
 * additive JSON fields inside digest-sealed `activationSet` bindings written by newer DevKit
 * releases while still verifying every canonical digest, identity uniqueness, and tamper invariant.
 */
export const ReadableActiveRuntimeManifestSetSchema: z.ZodType<ActiveRuntimeManifestSet> =
  z
    .strictObject({
      schema: z.literal('active-runtime-manifest-set/v1'),
      manifests: z.array(ReadableActiveRuntimeManifestEntrySchema),
      transitions: z.array(RuntimeManifestLifecycleTransitionSchema).default([]),
    })
    .superRefine(refineActiveRuntimeManifestSet);

export type ProductionRuntimeManifestDeclaration = z.infer<
  typeof ProductionRuntimeManifestDeclarationSchema
>;
export type ProductionRuntimeManifest = z.infer<typeof ProductionRuntimeManifestSchema>;
export type ProductionRuntimeTarget = z.infer<typeof ProductionRuntimeTargetSchema>;
export type DeclaredProductionRuntimeTarget = z.infer<
  typeof DeclaredProductionRuntimeTargetSchema
>;
export type RuntimeOperatorDeclaration = z.infer<typeof RuntimeOperatorDeclarationSchema>;
export type RuntimeOperatorLog = z.infer<typeof RuntimeOperatorLogSchema>;
export type ActiveRuntimeManifestSet = z.infer<typeof ActiveRuntimeManifestSetSchema>;

/** Normalized runtime manifest declaration with every declared `operator.app` materialized. */
export interface NormalizedProductionRuntimeManifestDeclaration {
  policy: ProductionRuntimeManifestDeclaration['policy'];
  targets: ProductionRuntimeTarget[];
  routes: ProductionRuntimeManifestDeclaration['routes'];
}

/**
 * Materialize an omitted `operator.app` on a declared systemd target from `projectId`.
 * Never synthesizes `operator` when the target declares no `operator` metadata.
 */
function normalizeDeclaredRuntimeTarget(
  target: DeclaredProductionRuntimeTarget,
  projectId: string,
): ProductionRuntimeTarget {
  if (target.kind !== 'systemd') return target;
  if (target.operator === undefined) {
    const { operator: _operator, ...rest } = target;
    return rest;
  }
  return {
    ...target,
    operator: {
      ...target.operator,
      app: target.operator.app ?? projectId,
    },
  };
}

/** Normalize every declared target's `operator.app` in a runtime manifest declaration. */
export function normalizeDeclaredRuntimeManifest(
  manifest: ProductionRuntimeManifestDeclaration,
  projectId: string,
): NormalizedProductionRuntimeManifestDeclaration {
  return {
    policy: manifest.policy,
    targets: manifest.targets.map((target) =>
      normalizeDeclaredRuntimeTarget(target, projectId),
    ),
    routes: manifest.routes,
  };
}
