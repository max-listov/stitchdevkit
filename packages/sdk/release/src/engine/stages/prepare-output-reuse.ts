import { randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import { operatorLine } from '../command-output.ts';
import type { ArtifactOperationEvidence } from '../evidence-schema.ts';
import { createReleaseLayout, type ReleaseLayout } from '../layout.ts';
import { readReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import {
  type ReusedOutputBindingMap,
  resolveReusedOutputBindings,
  reusedOutputSources,
} from '../reused-output.ts';
import { getRuntimeStatePaths, omittedRuntimeStatePaths } from '../runtime-state.ts';
import {
  assertAnchoredCopySupported,
  assertDirectoryChain,
  assertReusableTreeSafe,
  openDirectoryChain,
  reusableTreeDigest,
} from './prepare-tree.ts';
import type { ReleaseSourcePreparation } from './prepare-types.ts';

export async function reusePreparedOutputs({
  options,
  layout,
  sources,
  previousSha,
  artifactOperations,
}: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  sources: Pick<ReleaseSourcePreparation, 'gateCreatedReusedOutputs'>;
  previousSha: string | null;
  artifactOperations: ArtifactOperationEvidence[];
}): Promise<ReusedOutputBindingMap> {
  const reusedOutputs = options.plan?.reusedOutputs ?? [];
  let reusedOutputBindings: ReusedOutputBindingMap = {};
  if (reusedOutputs.length > 0) {
    if (!previousSha) {
      throw new Error('Selective release cannot reuse outputs without an active release');
    }
    const previousMetadata = await readReleaseMetadata(
      createReleaseLayout({ ...options, sha: previousSha }),
    );
    if (!previousMetadata.processActivation) {
      throw new Error('Active release has no process activation evidence for reuse');
    }
    reusedOutputBindings = resolveReusedOutputBindings({
      reusedOutputs,
      processBindings: previousMetadata.processActivation.bindings,
      selectedProcesses: options.plan?.processes ?? [],
      releasesRoot: layout.releasesRoot,
    });
    for (const output of reusedOutputs) {
      const binding = reusedOutputBindings[output];
      if (binding) {
        for (const sourceBinding of reusedOutputSources(binding)) {
          const source = path.join(sourceBinding.releaseRoot, output);
          if (!(await lstatOrNull(source)))
            throw new Error(`Reusable component output is missing: ${output}`);
          await assertDirectoryChain(sourceBinding.releaseRoot, path.dirname(source));
        }
        artifactOperations.push({
          id: 'reused-output-copy',
          durationMs: 0,
          bytes: 0,
          source: 'not-copied',
        });
        continue;
      }
      assertAnchoredCopySupported();
      const sourceRoot = path.join(layout.releasesRoot, previousSha);
      const source = path.join(sourceRoot, output);
      const target = path.join(layout.releaseRoot, output);
      const sourceEntry = await lstatOrNull(source);
      if (!sourceEntry) {
        throw new Error(`Reusable component output is missing: ${output}`);
      }
      await assertDirectoryChain(sourceRoot, path.dirname(source));
      const copyStartedAt = Date.now();
      const runtimeStatePaths = getRuntimeStatePaths(options.project).filter((entry) =>
        entry.startsWith(`${output}/`),
      );
      const declaredRuntimeStateLinks = new Map(
        runtimeStatePaths.map((entry) => [
          path.join(sourceRoot, entry),
          path.join(
            layout.runtimeRoot,
            'state',
            'runtime',
            'releases',
            previousSha,
            entry,
          ),
        ]),
      );
      const omittedPaths = omittedRuntimeStatePaths(
        output,
        getRuntimeStatePaths(options.project),
      );
      await assertReusableTreeSafe(sourceRoot, source, true, declaredRuntimeStateLinks);
      const trustedSourceDigest = await reusableTreeDigest(source, omittedPaths);
      const parent = await openDirectoryChain(layout.releaseRoot, path.dirname(target));
      const leaf = path.basename(target);
      const anchored = (name: string) => `/proc/self/fd/${parent.fd}/${name}`;
      const stagingLeaf = `.devkit-reuse-${randomUUID()}.staging`;
      const quarantineLeaf = `.devkit-reuse-${randomUUID()}.replaced`;
      let quarantined = false;
      let published = false;
      try {
        let replacementEvidence = sources.gateCreatedReusedOutputs.find(
          (entry) => entry.output === output,
        );
        const beforeCopy = await lstatOrNull(anchored(leaf));
        if (beforeCopy && !replacementEvidence) {
          throw new Error(`Reusable component output already exists: ${output}`);
        }
        if (!beforeCopy && replacementEvidence) {
          throw new Error(
            `Gate-created reusable output changed before replacement: ${output}`,
          );
        }
        if (!beforeCopy) {
          if (sourceEntry.isDirectory()) await mkdir(anchored(leaf));
          else {
            const reservation = await open(anchored(leaf), 'wx', 0o600);
            await reservation.close();
          }
          const reserved = await lstat(anchored(leaf));
          replacementEvidence = {
            output,
            dev: reserved.dev,
            ino: reserved.ino,
            mode: reserved.mode,
            size: reserved.size,
            mtimeMs: reserved.mtimeMs,
          };
        }
        await cp(source, anchored(stagingLeaf), {
          recursive: true,
          verbatimSymlinks: true,
        });
        const physicalParent = await realpath(`/proc/self/fd/${parent.fd}`);
        for (const runtimeStatePath of omittedPaths) {
          await rm(path.join(physicalParent, stagingLeaf, runtimeStatePath), {
            recursive: true,
            force: true,
          });
        }
        await assertReusableTreeSafe(
          layout.releaseRoot,
          path.join(physicalParent, stagingLeaf),
        );
        const stagedDigest = await reusableTreeDigest(
          path.join(physicalParent, stagingLeaf),
        );
        if (stagedDigest !== trustedSourceDigest) {
          throw new Error(`Reusable component output changed while copying: ${output}`);
        }
        await rename(anchored(leaf), anchored(quarantineLeaf));
        quarantined = true;
        const moved = await lstat(anchored(quarantineLeaf));
        if (
          !replacementEvidence ||
          moved.dev !== replacementEvidence.dev ||
          moved.ino !== replacementEvidence.ino ||
          moved.mode !== replacementEvidence.mode ||
          moved.size !== replacementEvidence.size ||
          moved.mtimeMs !== replacementEvidence.mtimeMs
        ) {
          await rename(anchored(quarantineLeaf), anchored(leaf));
          quarantined = false;
          throw new Error(
            `Gate-created reusable output changed before replacement: ${output}`,
          );
        }
        await rename(anchored(stagingLeaf), anchored(leaf));
        published = true;
        if (quarantined) {
          await rm(anchored(quarantineLeaf), { recursive: true, force: true });
          quarantined = false;
        }
      } finally {
        await rm(anchored(stagingLeaf), { recursive: true, force: true });
        if (quarantined && !published) {
          await rename(anchored(quarantineLeaf), anchored(leaf)).catch((cause: unknown) =>
            console.error(`${quarantineLeaf} could not be put back at ${leaf}`, cause),
          );
        }
        await parent.close();
      }
      operatorLine(`✓ materialized reusable build output: ${output}`);
      artifactOperations.push({
        id: 'reused-output-copy',
        durationMs: Date.now() - copyStartedAt,
        bytes: null,
        source: 'measured',
      });
    }
  }
  return reusedOutputBindings;
}
