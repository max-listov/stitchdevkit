import { createBunRuntimeAdapter } from '../adapters/bun-runtime.ts';
import type { ReleaseProjectInput } from '../contract/project.ts';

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

type ProductReleaseInput = NonNullable<ReleaseProjectInput['productRelease']>;
type ProductUnitInput = ProductReleaseInput['unit'];
type Commands = ReleaseProjectInput['commands'];
type Command = Commands['install'];

interface ManagedApplicationProjectDefaults {
  readonly environmentLink: string;
  readonly verificationReportFile: string;
  readonly attemptReportFile: string;
  readonly bootstrapSeedMarkerFile: string;
  readonly retainedReleases: number;
  readonly lockWaitSeconds: number;
  readonly candidate: ReleaseProjectInput['candidate'];
  readonly impact: { ignoredPaths: string[] };
  readonly recovery: ReleaseProjectInput['recovery'];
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
  | 'repositoryRoot'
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
  | 'environmentFile'
  | 'hostApps'
  | 'id'
  | 'managedApplicationComponents'
  | 'managedApplicationRuntime'
  | 'observation'
  | 'processSupervisor'
  | 'processes'
  | 'runtimeManifest'
  | 'runtimeRoot';

type ManagedApplicationReleaseProjectInput = Omit<
  ReleaseProjectInput,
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
    candidate?: Partial<ReleaseProjectInput['candidate']>;
    commands?: Partial<Commands>;
    productRelease?: Omit<Partial<ProductReleaseInput>, 'unit'> & {
      unit: Partial<ProductUnitInput> &
        Pick<ProductUnitInput, 'shippingPaths' | 'versionStrategy'>;
    };
  };

interface ManagedApplicationDefaultsContext {
  id: string;
  runtimeRoot: string | undefined;
  /** The preset's own build and test commands, which are what the node runs. */
  build: Command;
  test: Command;
}

function rootOf(context: ManagedApplicationDefaultsContext, field: string): string {
  if (context.runtimeRoot) return context.runtimeRoot;
  throw new Error(
    `managed application ${context.id} declares no runtime root, so ${field} cannot be derived from it; declare ${field} or the root`,
  );
}

/**
 * Fill what the project left out. The result is the full project input the
 * release schema has always parsed; nothing downstream sees a shorthand.
 */
export function withManagedApplicationProjectDefaults(
  project: ManagedApplicationProjectShorthand,
  context: ManagedApplicationDefaultsContext,
): ManagedApplicationReleaseProjectInput {
  const defaults = MANAGED_APPLICATION_PROJECT_DEFAULTS;
  const { productRelease: release, candidate, commands, ...declared } = project;
  const productRelease = release
    ? {
        ...release,
        target: release.target ?? 'production',
        registryFile:
          release.registryFile ??
          `${rootOf(context, 'productRelease.registryFile')}/state/runtime/product-release-registry.json`,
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
    repositoryRoot:
      project.repositoryRoot ?? `${rootOf(context, 'repositoryRoot')}/repo.git`,
    environmentLink: project.environmentLink ?? defaults.environmentLink,
    verificationReportFile:
      project.verificationReportFile ?? defaults.verificationReportFile,
    attemptReportFile: project.attemptReportFile ?? defaults.attemptReportFile,
    bootstrapSeedMarkerFile:
      project.bootstrapSeedMarkerFile ?? defaults.bootstrapSeedMarkerFile,
    retainedReleases: project.retainedReleases ?? defaults.retainedReleases,
    lockWaitSeconds: project.lockWaitSeconds ?? defaults.lockWaitSeconds,
    runtime:
      project.runtime ??
      createBunRuntimeAdapter({ packageFile: 'package.json', lockfile: 'bun.lock' }),
    candidate: {
      ttlSeconds: defaults.candidate.ttlSeconds,
      identityFiles: [...defaults.candidate.identityFiles],
      ...candidate,
    },
    impact: project.impact ?? { ignoredPaths: [...defaults.impact.ignoredPaths] },
    recovery: project.recovery ?? {
      verificationFailure: { ...defaults.recovery.verificationFailure },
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
        ...defaults.install,
        args: [...defaults.install.args],
        buildResourceLimits: { ...defaults.install.buildResourceLimits },
      },
      gates: context.test,
      build: context.build,
      ...commands,
    },
    probes: project.probes ? [...project.probes] : [],
    ...(productRelease ? { productRelease } : {}),
  };
}
