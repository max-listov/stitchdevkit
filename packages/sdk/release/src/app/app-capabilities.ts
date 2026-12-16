import { z } from 'zod';
import type { ReleaseContentCapability } from '../contract/adapters.ts';
import type { ReleaseCommand } from '../contract/command-schema.ts';
import { RelativePathSchema } from '../contract/paths.ts';
import { KebabIdentifierSchema } from '../contract/primitives.ts';
import {
  ReleaseBuildCacheSchema,
  ReleasePrepareCacheSchema,
} from '../contract/project-cache-schema.ts';
import { isContentCapability } from '../contract/project-capability-guards.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import { RouteTlsDeclarationSchema } from '../contract/routing.ts';
import { StaticServingSchema } from '../contract/static-site-contract.ts';
import type { ManagedApplicationPart } from '../managed-application/managed-application-parts.ts';
import { ManagedApplicationResourceLimitsSchema } from '../managed-application/managed-application-universal-gates.ts';
import { GateReadsSchema } from '../plan/component-plan.ts';
import {
  type AppScriptCommand,
  AppScriptCommandSchema,
  AppScriptSchema,
  AppStaticRoutesDeclarationSchema,
  MemoryMbSchema,
} from './app-schemas.ts';
import type { AppTree } from './app-tree.ts';
import {
  type AppPackageManifest,
  readAppManifest,
  requireAppScript,
  transitiveWorkspaceInputs,
} from './app-workspace.ts';

/**
 * A graph entry either names a package script or configures an existing gate by id.
 */
const AppGraphGateSchema = z.strictObject({
  script: AppScriptSchema.optional(),
  /** The package holding a new script. A derived gate keeps its own package. */
  dir: RelativePathSchema.optional(),
  /** `prepare` runs before every `validate` gate, so generated sources exist when they check. */
  phase: z.enum(['prepare', 'validate']).default('validate'),
  dependsOn: z.array(KebabIdentifierSchema).default([]),
  /** What the gate reads beside the tree; a gate that reads the database runs on the target. */
  reads: z.array(GateReadsSchema).optional(),
  memoryMb: MemoryMbSchema.optional(),
});

/** The gate graph, keyed by gate id. */
export const AppGateGraphSchema = z.record(KebabIdentifierSchema, AppGraphGateSchema);

/**
 * A workspace package no process runs: a schema, shared types, a library. Its scripts are the
 * package's own `check`, `test` and `build`; one that builds ships `outputs` (`<dir>/dist` by
 * default). A role or part whose package depends on it depends on it as a component.
 */
export const AppPartSchema = z.strictObject({
  dir: RelativePathSchema,
  /** Paths beside its own directory whose change selects this part. */
  inputs: z.array(z.string().min(1)).min(1).optional(),
  /**
   * The parts whose change selects this one, in place of those its package depends on; two
   * packages that depend on each other are a cycle until one of them names its own.
   */
  dependsOn: z.array(KebabIdentifierSchema).optional(),
  /** Which of the package's scripts the part runs; every one of the three it has by default. */
  runs: z
    .array(z.enum(['check', 'test', 'build']))
    .min(1)
    .optional(),
  outputs: z.array(RelativePathSchema).min(1).optional(),
  /** How the node serves this part's built files when it is a static web target. */
  serving: StaticServingSchema.optional(),
  /** Runtime target id for a served static part; defaults to the part id when `serving` is declared. */
  targetId: KebabIdentifierSchema.optional(),
  /** Routes on this static part's passport placements; `false` disables managed routes for this part. */
  routes: AppStaticRoutesDeclarationSchema.optional(),
  /** The certificate owner for every route on this static part's domains. */
  tls: RouteTlsDeclarationSchema.optional(),
  /** Declared probe ids attached selectively to this part's component when `universalProbes` is set. */
  componentProbes: z.array(KebabIdentifierSchema).optional(),
  resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
});
export type AppPart = z.infer<typeof AppPartSchema>;

/** The project capabilities a short declaration names beside its roles. */
export const AppCapabilityShape = {
  /** Learning or other content the release fingerprints, backs up and applies. */
  content: z
    .custom<ReleaseContentCapability>(isContentCapability, {
      error: 'content capability is invalid',
    })
    .optional(),
  /** Root script that takes a restore point before a pending migration. */
  restorePoint: AppScriptCommandSchema.optional(),
  /** Root script that checks the node's environment before the release prepares anything. */
  preflight: AppScriptCommandSchema.optional(),
  /** Root script that installs the candidate's dependencies; `install:boundaries` by convention. */
  install: AppScriptCommandSchema.optional(),
  /** Dependency and build caches the node keeps between candidates. */
  caches: z
    .strictObject({
      prepare: ReleasePrepareCacheSchema.optional(),
      builds: z.array(ReleaseBuildCacheSchema).min(1).optional(),
    })
    .optional(),
};

/** The command a root script stands for, with its admission when it names one. */
export function appScriptCommand(
  root: AppPackageManifest,
  command: AppScriptCommand,
  why: string,
): ReleaseCommand {
  const script = typeof command === 'string' ? command : command.script;
  return {
    executable: 'bun',
    args: ['run', requireAppScript(root, script, '.', why)],
    ...(typeof command === 'string'
      ? {}
      : { buildResourceLimits: { memoryMb: command.memoryMb } }),
  };
}

/** The directory of each declared part, keyed by directory. */
export function partsByDir(
  parts: Readonly<Record<string, z.infer<typeof AppPartSchema>>> | undefined,
): Map<string, string> {
  return new Map(Object.entries(parts ?? {}).map(([id, part]) => [part.dir, id]));
}

/**
 * Splits a package's workspace dependencies into the parts it depends on as components and the
 * directories that stay its inputs.
 */
export function splitWorkspaceDependencies(
  workspaceInputs: readonly string[],
  partDirs: ReadonlyMap<string, string>,
): { inputs: string[]; parts: string[] } {
  const inputs: string[] = [];
  const parts: string[] = [];
  for (const glob of workspaceInputs) {
    const part = partDirs.get(glob.replace(/\/\*\*$/u, ''));
    if (part === undefined) inputs.push(glob);
    else parts.push(part);
  }
  return { inputs, parts: [...new Set(parts)].sort() };
}

/** Refuses `targetId`, `routes`, or `tls` on a part that declares no `serving`. */
export function assertPartServingFields(
  partId: string,
  part: Pick<AppPart, 'serving' | 'targetId' | 'routes' | 'tls'>,
  scope = '',
): void {
  if (
    part.serving === undefined &&
    (part.targetId !== undefined || part.routes !== undefined || part.tls !== undefined)
  ) {
    throw new ReleaseRefusal(
      'app-part-serving-required',
      `part ${partId}${scope} declares ${[
        part.targetId !== undefined ? 'targetId' : null,
        part.routes !== undefined ? 'routes' : null,
        part.tls !== undefined ? 'tls' : null,
      ]
        .filter((name): name is string => name !== null)
        .join(', ')} without serving`,
    );
  }
}

const PART_SCRIPTS = ['check', 'test', 'build'];

/** The managed application parts a short declaration's `parts` stand for. */
export async function appParts(input: {
  parts: Readonly<Record<string, z.infer<typeof AppPartSchema>>>;
  tree: AppTree;
  root: AppPackageManifest;
}): Promise<ManagedApplicationPart[]> {
  const partDirs = partsByDir(input.parts);
  const lowered: ManagedApplicationPart[] = [];
  for (const [id, part] of Object.entries(input.parts)) {
    const manifest = await readAppManifest(input.tree, part.dir);
    const scripts = manifest.scripts ?? {};
    const workspaces = splitWorkspaceDependencies(
      await transitiveWorkspaceInputs({
        tree: input.tree,
        root: input.root,
        roleDir: part.dir,
        roleManifest: manifest,
      }),
      partDirs,
    );
    const runs =
      part.runs !== undefined
        ? new Set(
            part.runs.map((script) =>
              requireAppScript(manifest, script, part.dir, `part ${id} runs it`),
            ),
          )
        : new Set(PART_SCRIPTS.filter((script) => scripts[script] !== undefined));
    if (runs.size === 0)
      throw new ReleaseRefusal(
        'app-part-runs-nothing',
        `${part.dir}/package.json has none of "check", "test" or "build", and part ${id} is selected to run them. Add one, or leave the package out of parts`,
      );
    const builds = runs.has('build');
    assertPartServingFields(id, part);
    lowered.push({
      id,
      ...(part.dir !== '.' ? { packageRoot: part.dir } : {}),
      inputs: [`${part.dir}/**`, ...workspaces.inputs, ...(part.inputs ?? [])],
      dependencies: [
        ...(part.dependsOn ?? workspaces.parts.filter((dependency) => dependency !== id)),
      ],
      outputs: builds ? [...(part.outputs ?? [`${part.dir}/dist`])] : [],
      scripts: {
        ...(builds ? { build: 'build' } : {}),
        ...(runs.has('check') ? { check: 'check' } : {}),
        ...(runs.has('test') ? { test: 'test' } : {}),
      },
      ...(part.serving !== undefined ? { serving: part.serving } : {}),
      ...(part.targetId !== undefined ? { targetId: part.targetId } : {}),
      ...(part.componentProbes !== undefined
        ? { componentProbes: [...part.componentProbes] }
        : {}),
      ...(part.resourceLimits !== undefined
        ? { resourceLimits: part.resourceLimits }
        : {}),
    });
  }
  return lowered;
}
