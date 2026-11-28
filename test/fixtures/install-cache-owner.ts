import { acquireRunScratch } from '../../packages/sdk/src/run-scratch.ts';
import { temporaryRoots } from './temp-root.ts';

/** Isolated bytes per test, one process-owning lease per file, including failed files. */
export async function createInstallCacheOwner() {
  const owner = await acquireRunScratch({ prefix: 'bun-test-install-cache' });
  const cases = temporaryRoots({ lifetime: 'file', outsideRunner: 'caller-owns' });
  return {
    root: owner.root,
    async nextTest(): Promise<string> {
      await cases.removeAll();
      return cases.under(owner.root, 'case-');
    },
    release: () => owner.release(),
  };
}
