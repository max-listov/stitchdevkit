import path from 'node:path';
import type { ReleaseContext } from './commands.ts';
import type {
  LibraryArchiveSource,
  LibraryReleaseDeclaration,
  ResolvedLibraryTag,
} from './contract.ts';
import { githubReleaseStage, publishReleaseStage, verifyStage } from './forge-stages.ts';
import { npmStage } from './npm-stage.ts';
import type { LibraryStageSeams } from './release.ts';

export async function runTagStage(
  declaration: LibraryReleaseDeclaration,
  context: ReleaseContext,
  kind: 'github-release' | 'npm' | 'verify' | 'publish-release',
  tag: ResolvedLibraryTag,
  seams: LibraryStageSeams,
): Promise<void> {
  const { repository } = declaration.forge;
  const { assets, npm } = declaration;
  const directory = assets.builtOn === 'node' ? assets.directory(tag.name) : null;
  if (kind === 'github-release') {
    if (assets.builtOn !== 'node' || directory === null)
      throw new Error('library-assets-not-built-here');
    const title =
      declaration.releaseTitle === undefined ? undefined : declaration.releaseTitle(tag);
    return await githubReleaseStage(context, {
      repository,
      directory,
      ...(title === undefined ? {} : { title }),
      notes: () =>
        assets.notes({
          root: context.root,
          version: tag.version,
          tag: tag.name,
          directory: path.join(context.root, directory),
        }),
    });
  }
  if (kind === 'npm')
    return await npmStage(context, {
      repository,
      trigger: npm,
      packages: tag.packages,
      directory,
      project: declaration.journal.projectId,
      ...(seams.progressRoot === undefined ? {} : { progressRoot: seams.progressRoot }),
      ...(seams.environment === undefined ? {} : { environment: seams.environment }),
      githubRelease: declaration.githubRelease,
      ...(seams.published === undefined ? {} : { published: seams.published }),
      ...(seams.watch === undefined ? {} : { watch: seams.watch }),
      ...(seams.sleep === undefined ? {} : { sleep: seams.sleep }),
      ...(seams.registryFetch === undefined
        ? {}
        : { registryFetch: seams.registryFetch }),
      ...(seams.now === undefined ? {} : { now: seams.now }),
      ...(seams.npmVisibilityTimeoutMs === undefined
        ? {}
        : { visibilityTimeoutMs: seams.npmVisibilityTimeoutMs }),
      ...(seams.npmVisibilityPollIntervalMs === undefined
        ? {}
        : { visibilityPollIntervalMs: seams.npmVisibilityPollIntervalMs }),
    });
  if (kind === 'verify') {
    const archives: LibraryArchiveSource =
      assets.builtOn === 'node' ? { kind: 'release-asset' } : assets.archives;
    let defaultArchiveEvent: string | undefined;
    if (
      archives.kind === 'workflow-artifact' &&
      archives.event === undefined &&
      archives.workflow !== undefined &&
      archives.workflow !== npm.workflow
    ) {
      const matchingProof = declaration.proofs.find(
        (proof) => proof.kind === 'workflow-run' && proof.workflow === archives.workflow,
      );
      if (matchingProof !== undefined && matchingProof.kind === 'workflow-run')
        defaultArchiveEvent =
          matchingProof.event ??
          (matchingProof.start === undefined ? 'push' : 'workflow_dispatch');
    }
    return await verifyStage(context, {
      repository,
      packages: tag.packages,
      workflow: npm.workflow,
      npmTriggerKind: npm.kind,
      ...(defaultArchiveEvent === undefined ? {} : { defaultArchiveEvent }),
      archives,
      verify: assets.verify ?? null,
      project: declaration.journal.projectId,
      ...(seams.progressRoot === undefined ? {} : { progressRoot: seams.progressRoot }),
      ...(seams.environment === undefined ? {} : { environment: seams.environment }),
      ...(declaration.candidate === undefined
        ? {}
        : { branchPrefix: declaration.candidate.branchPrefix }),
      ...(seams.verifyNpm === undefined ? {} : { verifyNpm: seams.verifyNpm }),
    });
  }
  return await publishReleaseStage(context, { repository, latest: tag.latest });
}
