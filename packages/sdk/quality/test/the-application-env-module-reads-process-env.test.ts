import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const tempRoot = temporaryRoots();
const ROOT = resolve(import.meta.dir, '..');
const BIOME = resolve(devkitPackageRoot, '../..', 'node_modules/.bin/biome');

const READS_PROCESS_ENV = 'export const value = process.env.APPLICATION_VALUE;\n';

/**
 * `style/noProcessEnv` keeps `process.env` out of the application, and one module of it is where
 * reading the process environment is the point: the module that validates it once
 * (`stitchkit/env`), at `src/env.ts` or under `src/env/` of any package. The preset exempts that
 * module by path and nothing else, so a read anywhere beside it stays an error.
 */
test('the preset exempts the env module of a package from noProcessEnv and nothing beside it', async () => {
  const projectRoot = await tempRoot('devkit-quality-env-module-');
  await writeFile(
    resolve(projectRoot, 'biome.json'),
    JSON.stringify({ extends: [resolve(ROOT, 'configs/biome.json')] }),
  );
  const files = {
    exempt: [
      'packages/config/src/env.ts',
      'apps/web/src/env/server.ts',
      'apps/web/src/env/client/index.ts',
      'src/env.ts',
    ],
    diagnosed: [
      'packages/config/src/other.ts',
      'packages/config/src/environment.ts',
      'packages/config/src/cli/env.ts',
      'packages/config/env.ts',
      'packages/config/src/env.tsx',
    ],
  };
  for (const relative of [...files.exempt, ...files.diagnosed]) {
    const file = resolve(projectRoot, relative);
    await mkdir(resolve(file, '..'), { recursive: true });
    await writeFile(file, READS_PROCESS_ENV);
  }

  const { stdout, stderr } = await runProcess(
    [
      BIOME,
      'lint',
      '--reporter=github',
      '--max-diagnostics=none',
      '--only=style/noProcessEnv',
      `--config-path=${resolve(projectRoot, 'biome.json')}`,
      ...[...files.exempt, ...files.diagnosed].map((relative) =>
        resolve(projectRoot, relative),
      ),
    ],
    projectRoot,
  );
  const diagnosed = new Set<string>();
  for (const line of `${stdout}${stderr}`.split('\n')) {
    const match = /^::error\s+title=lint\/style\/noProcessEnv,file=([^,]+),/u.exec(line);
    if (match?.[1]) diagnosed.add(resolve(projectRoot, match[1]));
  }
  for (const relative of files.diagnosed)
    expect(diagnosed.has(resolve(projectRoot, relative)), relative).toBeTrue();
  for (const relative of files.exempt)
    expect(diagnosed.has(resolve(projectRoot, relative)), relative).toBeFalse();
});
