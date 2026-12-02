import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { omittedRuntimeStatePaths } from '../engine/runtime-state.ts';
import { readRetainedRelease } from '../runtime/generation-read.ts';

/** How many of the most written directories one finding names. */
const NAMED_DIRECTORIES = 5;

export const OutputWrittenAfterActivationSchema = z.strictObject({
  releaseRoot: z.string().startsWith('/'),
  output: z.string().min(1),
  /** Entries whose inode changed after the release record was last written. */
  entries: z.number().int().positive(),
  /** The directories holding most of them, most first. */
  directories: z.array(z.string().min(1)).min(1).max(NAMED_DIRECTORIES),
});

export type OutputWrittenAfterActivation = z.infer<
  typeof OutputWrittenAfterActivationSchema
>;

/**
 * Output trees of the serving releases that something wrote into after activation.
 *
 * The next release proves its predecessor by hashing these trees against the binding recorded at
 * activation, and refuses at `activate` when they differ. A framework that writes its cache inside
 * a declared output (Next.js, `.next/cache/images`) made that refusal the first sign: measured on a
 * consumer, 198 cache files inside `.next` and a release stopped with its candidate built. The
 * doctor asks the same question earlier and without reading a byte: the change time of every entry
 * against the release record, which activation writes last. A change time cannot be set back by
 * the writer, so a tree reported clean here was not written; one reported here is checked by the
 * hash at the next activation, and the remedy is the same either way — declare the path in
 * `runtimeStatePaths`, or stop the runtime writing there.
 */
export async function outputsWrittenAfterActivation(snapshot: {
  rows: ReadonlyArray<{
    binding?: {
      status: string;
      releaseRoot: string;
      outputs: Record<string, string>;
    } | null;
  }>;
}): Promise<OutputWrittenAfterActivation[]> {
  const outputsByRoot = new Map<string, Set<string>>();
  for (const row of snapshot.rows) {
    if (row.binding?.status !== 'verified') continue;
    const outputs = outputsByRoot.get(row.binding.releaseRoot) ?? new Set<string>();
    for (const output of Object.keys(row.binding.outputs)) outputs.add(output);
    outputsByRoot.set(row.binding.releaseRoot, outputs);
  }
  const found: OutputWrittenAfterActivation[] = [];
  for (const [releaseRoot, outputs] of [...outputsByRoot].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    /* A root without its record is not a release this question applies to. */
    const record = await orNullWhenAbsent(() =>
      lstat(path.join(releaseRoot, '.release.json')),
    );
    if (!record) continue;
    const retained = await readRetainedRelease(releaseRoot);
    const runtimeStatePaths = Object.values(retained?.runtimeGenerations ?? {}).flatMap(
      (generation) => generation.process.runtimeStatePaths,
    );
    for (const output of [...outputs].sort()) {
      const written = await entriesChangedAfter(
        path.join(releaseRoot, output),
        omittedRuntimeStatePaths(output, runtimeStatePaths),
        record.mtimeMs,
      );
      if (written.size === 0) continue;
      found.push({
        releaseRoot,
        output,
        entries: [...written.values()].reduce((sum, count) => sum + count, 0),
        directories: [...written]
          .sort(([a, left], [b, right]) => right - left || a.localeCompare(b))
          .slice(0, NAMED_DIRECTORIES)
          .map(([directory]) => (directory === '' ? output : `${output}/${directory}`)),
      });
    }
  }
  return found;
}

/** Entries below `root` changed after `since`, counted per parent directory relative to `root`. */
async function entriesChangedAfter(
  root: string,
  omitted: ReadonlySet<string>,
  since: number,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const visit = async (relative: string): Promise<void> => {
    if (omitted.has(relative)) return;
    const entry = relative ? path.join(root, relative) : root;
    /* An entry the runtime removed between the listing and this read was written, and is gone. */
    const status = await orNullWhenAbsent(() => lstat(entry));
    if (!status) return;
    if (relative && status.ctimeMs > since) {
      const parent = path.posix.dirname(relative);
      const key = parent === '.' ? '' : parent;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (!status.isDirectory()) return;
    const names = await orNullWhenAbsent(() => readdir(entry));
    for (const name of (names ?? []).sort())
      await visit(relative ? `${relative}/${name}` : name);
  };
  await visit('');
  return counts;
}
