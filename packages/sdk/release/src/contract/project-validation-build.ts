import path from 'node:path';
import { DEFAULT_HERMETIC_BUILD_BOUNDS } from '../build/build-bounds-contract.ts';
import { resolveBuildMode } from '../build/build-mode.ts';
import {
  batchReleaseBuilds,
  orderReleaseGates,
  sourceGateDependencyProblems,
} from '../plan/component-plan.ts';
import { getRootDirectory } from './paths.ts';
import { mergedStandardErrorProcesses } from './project-schema.ts';
import type { ProjectIssueSink, ReleaseProjectBase } from './project-validation-types.ts';
import { assertRuntimeErrorPatterns } from './runtime-error-signals.ts';

/** Bounds, pinned data and component commands: what a build may declare given the mode it builds in. */
export function validateBuildDeclarations(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const buildMode = resolveBuildMode(project);
  if (project.buildBounds && buildMode !== 'portable-artifact') {
    ctx.addIssue({
      code: 'custom',
      path: ['buildBounds'],
      message:
        'only a portable-artifact build declares bounds: a build-in-place build is not transferable, so bounding it would promise something its bytes do not carry',
    });
  }
  if (project.buildSite === 'producer') {
    if (buildMode !== 'portable-artifact')
      ctx.addIssue({
        code: 'custom',
        path: ['buildSite'],
        message:
          'producer-build-needs-portable-artifact: only a portable-artifact build can be built on the machine that deploys; a build-in-place build is valid where it was built and nowhere else',
      });
    if (project.buildData.length > 0)
      ctx.addIssue({
        code: 'custom',
        path: ['buildSite'],
        message:
          'producer-build-reads-no-node-data: pinned build data is supplied by the node, and a build on the producer never sees it; build such a project on the node',
      });
  }
  if (project.buildData.length > 0) {
    if (buildMode !== 'portable-artifact') {
      ctx.addIssue({
        code: 'custom',
        path: ['buildData'],
        message:
          'a build-in-place build reads its data where the data lives; pinning a snapshot would claim a portability this mode does not offer',
      });
    }
    /*
     * A pinned snapshot is only pinned if the live source is out of reach.
     * Without the network denied, the build can read the database directly and
     * the digest becomes decoration: the identity would name bytes the build
     * did not necessarily use. So the declaration is refused rather than
     * accepted as a promise the node does not keep.
     */
    if (!(project.buildBounds ?? DEFAULT_HERMETIC_BUILD_BOUNDS).includes('network')) {
      ctx.addIssue({
        code: 'custom',
        path: ['buildData'],
        message:
          'a build that declares data must also declare the network bound: with the live source still reachable the pinned digest names bytes the build was free to ignore',
      });
    }
    const ids = project.buildData.map((entry) => entry.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['buildData'],
        message: 'each body of build data is declared once',
      });
    }
    const names = project.buildData.map((entry) => entry.environmentName);
    const declaredNames = new Set(project.environmentNames?.required ?? []);
    for (const name of names) {
      if (declaredNames.has(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['buildData'],
          message: `${name} names a data snapshot and a required environment name at once; the node fills it from one place or the other, never both`,
        });
      }
    }
  }
  if (project.componentCommands) {
    try {
      orderReleaseGates(
        Object.keys(project.componentCommands.gates),
        project.componentCommands.gates,
      );
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['componentCommands', 'gates'],
        message: error instanceof Error ? error.message : 'invalid gate dependency graph',
      });
    }
    for (const message of sourceGateDependencyProblems(project.componentCommands.gates)) {
      ctx.addIssue({ code: 'custom', path: ['componentCommands', 'gates'], message });
    }
    try {
      batchReleaseBuilds(
        Object.keys(project.componentCommands.builds),
        project.componentCommands.builds,
      );
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['componentCommands', 'builds'],
        message:
          error instanceof Error ? error.message : 'invalid build dependency graph',
      });
    }
  }
}

/** The patterns the engine reads a process's failures by must compile, and be read from a stream that exists. */
export function validateRuntimeErrorSignals(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const { errorLog, combinedLog } = project.runtimeErrorSignals;
  if (project.processes.length > 0 && errorLog.length + combinedLog.length === 0)
    ctx.addIssue({
      code: 'custom',
      path: ['runtimeErrorSignals'],
      message:
        'runtime-error-signals-empty: declare at least one pattern in errorLog or combinedLog, or the release has no runtime-error gate at all',
    });
  try {
    assertRuntimeErrorPatterns(project.runtimeErrorSignals.errorLog, 'error log');
    assertRuntimeErrorPatterns(project.runtimeErrorSignals.combinedLog, 'combined log');
    assertRuntimeErrorPatterns(
      project.runtimeErrorSignals.errorLogExclusions ?? [],
      'error log exclusion',
    );
    assertRuntimeErrorPatterns(
      project.runtimeErrorSignals.combinedLogExclusions ?? [],
      'combined log exclusion',
    );
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      path: ['runtimeErrorSignals'],
      message: error instanceof Error ? error.message : 'invalid pattern',
    });
  }

  /*
   * A pattern written for stderr must not quietly start reading stdout.
   *
   * A revision-bound unit sends both streams to one file, so `logs.error` is
   * a file nothing writes. Two answers were tried and both are wrong in the
   * same silent way: evaluating the patterns against a file that does not
   * exist makes a consumer's declared signals stop matching without a word,
   * and evaluating them against the merged stream widens them to every
   * ordinary line the application writes. The second was shipped, and a
   * pattern authored for rare stderr — `\bError\b` — matched the field name
   * `"errorName":"Error"` inside a handled warning and rolled back a release
   * whose process had already booted and was serving.
   *
   * `combinedLog` is the field that already means "patterns for the merged
   * stream", so the answer is to say so once, here, rather than to redirect
   * one field into another behind the declaration's back. Loud and at the
   * boundary: the project is refused with the processes named and the field
   * to move the patterns to.
   */
  const mergedStreamProcesses = mergedStandardErrorProcesses(project);
  if (
    mergedStreamProcesses.length > 0 &&
    project.runtimeErrorSignals.errorLog.length > 0
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['runtimeErrorSignals', 'errorLog'],
      message:
        `runtime-error-signals-read-a-merged-stream: ${mergedStreamProcesses.join(', ')} ` +
        'run under a revision-bound systemd unit, which sends stdout and stderr to one file, ' +
        'so nothing writes the error log these patterns name. Move them to ' +
        '`runtimeErrorSignals.combinedLog`, which is read against that file — and narrow them ' +
        'first, because they will be evaluated against every line the application writes, not ' +
        'only its failures.',
    });
  }
}

/** Build caches, build inputs and the content capability each have one owner of an id and a target. */
export function validateBuildOwnership(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const cacheIds = new Set<string>();
  const cacheTargets = new Set<string>();
  for (const cache of project.buildCaches) {
    if (cacheIds.has(cache.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['buildCaches'],
        message: `build cache id must be unique: ${cache.id}`,
      });
    }
    if (cacheTargets.has(cache.candidatePath)) {
      ctx.addIssue({
        code: 'custom',
        path: ['buildCaches'],
        message: `build cache target must be unique: ${cache.candidatePath}`,
      });
    }
    if (cache.writtenInPlace !== undefined && cache.transfer !== 'link') {
      ctx.addIssue({
        code: 'custom',
        path: ['buildCaches'],
        message: `build cache ${cache.id} declares writtenInPlace and is copied: every file of a copied cache is already its own, so the declaration only means something with transfer: 'link'`,
      });
    }
    cacheIds.add(cache.id);
    cacheTargets.add(cache.candidatePath);
  }

  const buildInputIds = new Set<string>();
  for (const provider of project.buildInputs) {
    if (buildInputIds.has(provider.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['buildInputs'],
        message: `build input provider id must be unique: ${provider.id}`,
      });
    }
    buildInputIds.add(provider.id);
  }
  if (project.content && buildInputIds.has(project.content.id)) {
    ctx.addIssue({
      code: 'custom',
      path: ['content'],
      message: `content capability id collides with build input provider: ${project.content.id}`,
    });
  }
}

/** The state directories every report and cache is written under are declared. */
export function validateStateDirectories(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const stateDirectories = new Set(project.stateDirectories);
  for (const requiredDirectory of [
    'logs',
    path.dirname(project.verificationReportFile),
    path.dirname(project.attemptReportFile),
    ...project.buildCaches.map((cache) => getRootDirectory(cache.statePath)),
    ...project.gateCaches.map((cache) => getRootDirectory(cache.statePath)),
    ...(project.prepareCache ? [getRootDirectory(project.prepareCache.statePath)] : []),
  ]) {
    if (!stateDirectories.has(requiredDirectory)) {
      ctx.addIssue({
        code: 'custom',
        path: ['stateDirectories'],
        message: `state directory is required: ${requiredDirectory}`,
      });
    }
  }
}
