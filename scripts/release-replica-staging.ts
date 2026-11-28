import { chmod, lstat, mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { shellQuote } from '../packages/sdk/src/shell-quote.ts';

/** Resolve existing ancestors too: lexical separation does not protect a store behind an alias. */
export async function manageReplicaStaging(
  input: {
    originRoot: string;
    stagingRoot: string;
    trustKey: string;
    retainedRoots?: readonly string[];
    retainedKeys?: readonly string[];
  },
  action: 'prepare' | 'create' | 'remove',
) {
  const physical = async (file: string): Promise<string> => {
    const tail: string[] = [];
    let ancestor = file;
    for (;;) {
      try {
        return path.join(await realpath(ancestor), ...tail);
      } catch (cause) {
        if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT'))
          throw cause;
        tail.unshift(path.basename(ancestor));
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw cause;
        ancestor = parent;
      }
    }
  };
  const inside = (file: string, root: string) =>
    file === root || file.startsWith(`${root}/`);
  const inspect = async () => {
    const [store, staging, key, retainedRoots, retainedKeys] = await Promise.all([
      physical(input.originRoot),
      physical(input.stagingRoot),
      physical(input.trustKey),
      Promise.all((input.retainedRoots ?? []).map(physical)),
      Promise.all((input.retainedKeys ?? []).map(physical)),
    ]);
    if (
      inside(store, staging) ||
      inside(staging, store) ||
      inside(key, staging) ||
      inside(key, store) ||
      retainedRoots.some((root) => inside(root, staging) || inside(staging, root)) ||
      retainedKeys.some((file) => inside(file, staging))
    )
      throw new Error('replica-physical-path-overlap');
    const keyFile = await lstat(input.trustKey);
    if (!keyFile.isFile()) throw new Error('replica-trust-key-not-regular');
    const staged = await lstat(input.stagingRoot).catch((cause: unknown) => {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')
        return null;
      throw cause;
    });
    if (staged && !staged.isDirectory()) throw new Error('replica-staging-not-directory');
    return staging;
  };
  const expected = await inspect();
  if (action !== 'create') await rm(input.stagingRoot, { recursive: true, force: true });
  if (action !== 'remove') {
    if ((await inspect()) !== expected)
      throw new Error('replica-staging-ancestor-changed');
    await mkdir(input.stagingRoot, { recursive: action === 'prepare' });
    await chmod(input.stagingRoot, 0o700);
  }
}

/** Validation and its filesystem mutation run on the destination in the same finite process. */
export function replicaStagingCommand(
  input: Parameters<typeof manageReplicaStaging>[0],
  action: Parameters<typeof manageReplicaStaging>[1],
) {
  const program = `
import {chmod,lstat,mkdir,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
const manage=${manageReplicaStaging.toString()};
await manage(${JSON.stringify(input)},${JSON.stringify(action)});
`;
  return `bun --no-install -e ${shellQuote(program)}`;
}
