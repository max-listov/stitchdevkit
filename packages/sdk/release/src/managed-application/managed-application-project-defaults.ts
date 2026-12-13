import { createBunRuntimeAdapter } from '../adapters/bun-runtime.ts';
import type { RepositoryReleaseProjectInput } from '../contract/project.ts';

/*
 * What a managed application's release project says when it says nothing.
 *
 * Four consumers, their release projects resolved and compared field by field:
 * of about three hundred leaves, forty-six were identical in all four and five
 * more were a function of the application's id and root. Every one of those was
 * typed by hand in every consumer, copied from its neighbour, and free to drift.
 * They are written here once. A field a project declares still wins — this is a
 * default, not a rule — and nothing that depends on the machine (the host, the
 * launcher, the user, the calendar's time zone) is guessed.
 */

type ProductReleaseInput = NonNullable<RepositoryReleaseProjectInput['productRelease']>;
type ProductUnitInput = ProductReleaseInput['unit'];
type Commands = RepositoryReleaseProjectInput['commands'];
type Command = Commands['install'];

interface ManagedApplicationProjectDefaults {
  readonly environmentLink: string;
  readonly verificationReportFile: string;
  readonly attemptReportFile: string;
  readonly bootstrapSeedMarkerFile: string;
  readonly retainedReleases: number;
  readonly lockWaitSeconds: number;
  readonly candidate: RepositoryReleaseProjectInput['candidate'];
  readonly impact: { ignoredPaths: string[] };
  readonly recovery: RepositoryReleaseProjectInput['recovery'];
  readonly install: Command;
  readonly observation: { deploymentId: string; environment: string };
}

export const MANAGED_APPLICATION_PROJECT_DEFAULTS: ManagedApplicationProjectDefaults = {
  environmentLink: '.env',
  verificationReportFile: 'runtime/last-release-verification.json',
  attemptReportFile: 'runtime/last-release-attempt.json',
  bootstrapSeedMarkerFile: 'runtime/bootstrap-seed.json',
  retainedReleases: 3,
  lockWaitSeconds: 300,
  /*
   * The root lockfile every consumer holds. An explicit consumer gate declaration is optional
   * (standard repositories derive their gate from `package.json`), so requiring it in candidate
   * identity would break projects without a custom gate declaration. A project whose release
   * tooling is a package of its own names that package's lock itself: the runner refuses to build
   * from an installation whose lock the identity leaves out (`release-runner-lock-unbound`), and a
   * project that keeps only its declaration has no second lock to name.
   */
  candidate: {
    ttlSeconds: 86_400,
    identityFiles: ['bun.lock'],
  },
  impact: { ignoredPaths: ['docs/**', 'README.md'] },
  recovery: {
    verificationFailure: {
      withoutDatabaseChanges: 'rollback',
      withDatabaseChanges: 'manual',
    },
  },
  install: {
    executable: 'bun',
    args: ['run', 'install:boundaries'],
    buildResourceLimits: { memoryMb: 512 },
  },
  observation: { deploymentId: 'primary', environment: 'production' },
};

type DefaultedField =
  | 'environmentLink'
  | 'verificationReportFile'
  | 'attemptReportFile'
  | 'bootstrapSeedMarkerFile'
  | 'retainedReleases'
  | 'lockWaitSeconds'
  | 'runtime'
  | 'candidate'
  | 'impact'
  | 'recovery'
  | 'commands'
  | 'probes'
  | 'productRelease';

/** What a managed application's project leaves to its release: see `managed-application-release.ts`. */
type DerivedProjectField =
  | 'componentCommands'
  | 'hostApps'
  | 'id'
  | 'managedApplicationComponents'
  | 'managedApplicationRuntime'
  | 'observation'
  | 'processSupervisor'
  | 'processes'
  | 'runtimeManifest';

type ManagedApplicationReleaseProjectInput = Omit<
  RepositoryReleaseProjectInput,
  DerivedProjectField
>;

/**
 * The project half of a managed application's release, with every field this
 * module can answer made optional. Objects are merged one level deep: a project
 * that names only `candidate.identityFiles` keeps the default time to live.
 */
export type ManagedApplicationProjectShorthand = Omit<
  ManagedApplicationReleaseProjectInput,
  DefaultedField
> &
  Partial<
    Pick<
      ManagedApplicationReleaseProjectInput,
      Exclude<DefaultedField, 'candidate' | 'commands' | 'productRelease'>
    >
  > & {
    candidate?: Partial<RepositoryReleaseProjectInput['candidate']>;
    commands?: Partial<Commands>;
    productRelease?: Omit<Partial<ProductReleaseInput>, 'unit'> & {
      unit: Partial<ProductUnitInput> &
        Pick<ProductUnitInput, 'shippingPaths' | 'versionStrategy'>;
    };
  };

interface ManagedApplicationDefaultsContext {
  id: string;
  /** The preset's own build and test commands, which are what the node runs. */
  build: Command;
  test: Command;
}

/**
 * Fill what the project left out. The result is the full project input the
 * release schema has always parsed; nothing downstream sees a shorthand.
 */
export function withManagedApplicationProjectDefaults(
  project: ManagedApplicationProjectShorthand,
  context: ManagedApplicationDefaultsContext,
): ManagedApplicationReleaseProjectInput {
  const { productRelease: release, candidate, commands, ...declared } = project;
  const productRelease = release
    ? {
        ...release,
        target: release.target ?? 'production',
        unit: {
          ...release.unit,
          id: release.unit.id ?? context.id,
          kind: release.unit.kind ?? 'application',
          manifest: release.unit.manifest ?? 'package.json',
          tagPrefix: release.unit.tagPrefix ?? 'v',
          changelog: release.unit.changelog ?? 'CHANGELOG.md',
          targets: release.unit.targets ?? ['production'],
          members: release.unit.members ?? [],
        },
      }
    : undefined;
  return {
    ...declared,
    environmentLink:
      project.environmentLink ?? MANAGED_APPLICATION_PROJECT_DEFAULTS.environmentLink,
    verificationReportFile:
      project.verificationReportFile ??
      MANAGED_APPLICATION_PROJECT_DEFAULTS.verificationReportFile,
    attemptReportFile:
      project.attemptReportFile ?? MANAGED_APPLICATION_PROJECT_DEFAULTS.attemptReportFile,
    bootstrapSeedMarkerFile:
      project.bootstrapSeedMarkerFile ??
      MANAGED_APPLICATION_PROJECT_DEFAULTS.bootstrapSeedMarkerFile,
    retainedReleases:
      project.retainedReleases ?? MANAGED_APPLICATION_PROJECT_DEFAULTS.retainedReleases,
    lockWaitSeconds:
      project.lockWaitSeconds ?? MANAGED_APPLICATION_PROJECT_DEFAULTS.lockWaitSeconds,
    runtime:
      project.runtime ??
      createBunRuntimeAdapter({ packageFile: 'package.json', lockfile: 'bun.lock' }),
    candidate: {
      ttlSeconds: MANAGED_APPLICATION_PROJECT_DEFAULTS.candidate.ttlSeconds,
      identityFiles: [...MANAGED_APPLICATION_PROJECT_DEFAULTS.candidate.identityFiles],
      ...candidate,
    },
    impact: project.impact ?? {
      ignoredPaths: [...MANAGED_APPLICATION_PROJECT_DEFAULTS.impact.ignoredPaths],
    },
    recovery: project.recovery ?? {
      verificationFailure: {
        ...MANAGED_APPLICATION_PROJECT_DEFAULTS.recovery.verificationFailure,
      },
    },
    /*
     * A managed application always releases through its component plan, so the
     * node runs the preset's gates and build and never these two. They are
     * still a required part of every project, and the honest value is the
     * command the plan itself runs, not a second script somebody has to keep
     * in step with it.
     */
    commands: {
      install: {
        ...MANAGED_APPLICATION_PROJECT_DEFAULTS.install,
        args: [...MANAGED_APPLICATION_PROJECT_DEFAULTS.install.args],
        buildResourceLimits: {
          ...MANAGED_APPLICATION_PROJECT_DEFAULTS.install.buildResourceLimits,
        },
      },
      gates: releaseCommandOf(context.test),
      build: releaseCommandOf(context.build),
      ...commands,
    },
    probes: project.probes ? [...project.probes] : [],
    ...(productRelease ? { productRelease } : {}),
  };
}

/**
 * The part of a component's command the project's own commands hold. A gate or a build of the
 * component graph carries its place in that graph (`dependsOn`, `phase`), which the project's
 * command schema does not know and refuses.
 */
function releaseCommandOf(command: Command): Command {
  const { executable, args, cwd, buildResourceClass, buildResourceLimits } = command;
  return {
    executable,
    args,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(buildResourceClass !== undefined ? { buildResourceClass } : {}),
    ...(buildResourceLimits !== undefined ? { buildResourceLimits } : {}),
  };
}
