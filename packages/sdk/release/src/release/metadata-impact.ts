import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { matchesReleasePath } from '../plan/release-path-pattern.ts';
import type { ReleaseUnit } from './unit-contract.ts';

const ManifestSchema = z.looseObject({ version: z.string().min(1) });

/**
 * What a release writes about itself: a unit manifest whose only change is its `version`, and the
 * unit's changelog. The engine writes both when it pins a version, so every release carries them;
 * as inputs, a changelog no component owns would be unclassified and make every release full, and
 * a lockstep version would republish every owner of a member manifest.
 *
 * A component that reads one of them says so, and then it is that component's input rather than
 * metadata. The changelog is claimed by `inputs` or `runtimeInputs`: an application that serves its
 * own changelog is republished when it moves. A manifest is claimed only by `runtimeInputs`,
 * because `inputs` globs such as `packages/x/**` cover a member manifest without reading its
 * version. Dependency and script edits of a manifest are inputs whoever owns it, and a manifest
 * whose `from` or `to` revision is not a JSON object with a non-empty string `version` is left as
 * an ordinary changed path rather than classified as metadata.
 */
export async function classifyReleaseMetadataPaths(input: {
  root: string;
  from: string;
  to: string;
  paths: string[];
  unit: ReleaseUnit | undefined;
  /** Only what a component declares it reads. */
  graph: {
    components: ReadonlyArray<{
      inputs: readonly string[];
      runtimeInputs?: readonly string[] | undefined;
    }>;
  };
}): Promise<string[]> {
  const { unit } = input;
  if (!unit) return [];
  const claimedBy = (globs: readonly string[]) => (file: string) =>
    matchesReleasePath(file, globs);
  const readAtRuntime = claimedBy(
    input.graph.components.flatMap((one) => one.runtimeInputs ?? []),
  );
  const owned = claimedBy(input.graph.components.flatMap((one) => one.inputs));
  const manifests = [unit.manifest, ...unit.members];
  const result = input.paths.filter(
    (file) => file === unit.changelog && !readAtRuntime(file) && !owned(file),
  );
  for (const file of input.paths.filter(
    (one) => manifests.includes(one) && !readAtRuntime(one),
  )) {
    const read = async (sha: string) =>
      runStageCommand({
        command: 'git',
        args: ['show', `${sha}:${file}`],
        cwd: input.root,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES }, exit: 'judge' },
      });
    const [before, after] = await Promise.all([read(input.from), read(input.to)]);
    if (before.exitCode !== 0 || after.exitCode !== 0) continue;
    const old = ManifestSchema.safeParse(parseJsonOrNull(before.stdout));
    const next = ManifestSchema.safeParse(parseJsonOrNull(after.stdout));
    if (!old.success || !next.success) continue;
    const { version: oldVersion, ...oldInputs } = old.data;
    const { version: nextVersion, ...newInputs } = next.data;
    if (
      oldVersion !== nextVersion &&
      canonicalJson(oldInputs) === canonicalJson(newInputs)
    )
      result.push(file);
  }
  return result.sort();
}
