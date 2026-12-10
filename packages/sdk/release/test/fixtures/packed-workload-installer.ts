import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withRunScratch } from 'stitchdevkit';
import { packSdkArtifact } from '../../../../../test/fixtures/pack-sdk-artifact.ts';
import { requireProcess } from '../../../../../test/fixtures/run-process.ts';

/** Packaging belongs to this owner fixture; the public consumer receives only the installed entry. */
export async function installPackedWorkloadFixture(root: string, targetRoot: string) {
  const packageRoot = path.resolve(import.meta.dir, '../../..');
  // The installed surface is the test subject; its author SDK, archive and cache
  // are preparation inputs whose lifetime ends before the first public invocation.
  await withRunScratch(
    { prefix: 'packed-workload-owner', base: root },
    async (scratch) => {
      const artifacts = path.join(scratch.root, 'artifacts');
      const owner = path.join(scratch.root, 'owner-sdk');
      const processPolicy =
        Bun.env.DEVKIT_TEST_SCRATCH_OWNED === '1' && Bun.env.BUN_INSTALL_CACHE_DIR
          ? {}
          : {
              environmentWith: {
                BUN_INSTALL_CACHE_DIR: path.join(scratch.root, 'install-cache'),
              },
            };
      await mkdir(artifacts);
      await mkdir(owner);
      const artifact = await packSdkArtifact(packageRoot, artifacts);
      await writeFile(
        path.join(owner, 'package.json'),
        JSON.stringify({
          private: true,
          type: 'module',
          dependencies: { stitchdevkit: `file:${artifact.archivePath}` },
        }),
      );
      await requireProcess(
        [process.execPath, 'install', '--ignore-scripts', '--prefer-offline'],
        owner,
        processPolicy,
      );
      const installer = `import {installHostApps} from 'stitchdevkit/release';import path from 'node:path';import {realpath} from 'node:fs/promises';const entry=await realpath(Bun.resolveSync('stitchdevkit',process.cwd()));if(!entry.startsWith(path.join(process.cwd(),'node_modules')+path.sep))throw new Error('fixture resolved source instead of archive');await installHostApps({packageRoot:path.dirname(path.dirname(entry)),targetRoot:${JSON.stringify(targetRoot)},nodeId:'disposable-launch-fixture'});`;
      await writeFile(path.join(owner, 'install.ts'), installer);
      await requireProcess([process.execPath, 'install.ts'], owner, processPolicy);
    },
  );
}
