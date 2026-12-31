import { expect } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runtimeManifestRegistryLockPath } from '../src/runtime/manifest-registry.ts';
import { releasedApplication } from './fixtures/released-application.ts';

const tempRoot = temporaryRoots();
const source = (file: string) =>
  JSON.stringify(path.resolve(import.meta.dir, '../src', file));

/*
 * The read service of a node may write its own state and nothing else, and the runtime root of an
 * application lies outside of it. The kernel refuses a write there even to root, with `EROFS`.
 */
testRequiring(missingFrom(needs.root(), needs.linux(), needs.command('unshare')))(
  'a service that may not write below an application still follows its log',
  async () => {
    const root = await tempRoot('devkit-confined-follow-');
    const { catalogFile, runtimeRoot } = await releasedApplication(root);
    const lockFile = runtimeManifestRegistryLockPath(runtimeRoot);
    const reader = path.join(root, 'reader.ts');
    await writeFile(
      reader,
      `import { followHostAppsLog } from ${source('host-apps/log-follow.ts')};
import { createHostAppsOperator } from ${source('host-apps/operator.ts')};
const { logSlice } = createHostAppsOperator({ catalogFile: ${JSON.stringify(catalogFile)} });
const signal = AbortSignal.timeout(20_000);
for await (const said of followHostAppsLog({ logSlice, target: 'alpha/web', lines: 10, signal })) {
  console.log(JSON.stringify(said.status === 'ok' ? said.lines : said));
  break;
}
`,
    );
    const confined = () =>
      runProcess(
        [
          'unshare',
          '--mount',
          'sh',
          '-ec',
          'mount --bind "$1" "$1"; mount -o remount,bind,ro "$1"; exec "$2" "$3"',
          'confined',
          runtimeRoot,
          process.execPath,
          reader,
        ],
        root,
        { timeoutMs: 30_000 },
      );

    /* No release has taken the lock yet: the refusal names the tree, not a missing file. */
    const without = await confined();
    expect(without.exitCode).not.toBe(0);
    expect(without.stderr).toContain('EROFS');

    const trace = 'the last writer\n';
    await writeFileAtomic(lockFile, trace, { mode: 0o640 });
    const read = await confined();
    expect(read.stdout.trim(), read.stderr).toBe('["one","two"]');
    expect(await readFile(lockFile, 'utf8')).toBe(trace);
  },
  60_000,
);
