import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runInstalledCli } from './packaged-cli-smoke.ts';

/**
 * The declaration of a project that releases from its declaration alone: a managed application in
 * its short form, which is all `explain` resolves. Nothing here is executed on a node.
 */
const DECLARATION = `import { defineManagedApplicationRelease } from 'stitchdevkit/release';

export const managedApplicationRelease = defineManagedApplicationRelease({
  application: {
    id: 'packaged-worker',
    entrypoint: 'dist/index.js',
    inputs: ['src/**', 'package.json', 'bun.lock'],
    outputs: ['dist'],
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    resourceLimits: { gates: { memoryMb: 2048 }, builds: { memoryMb: 512 } },
    runtime: {
      mode: 'systemd',
      runtimeRoot: '/srv/packaged-worker',
      environmentFile: '/etc/packaged-worker/env',
      unit: 'packaged-worker.service',
      launcher: '/usr/local/bin/bun',
      user: 'worker',
      group: 'worker',
      probe: { kind: 'application-state', timeoutMs: 30_000 },
    },
    resourceBudget: { memoryMb: 200, cpuPercent: 100 },
    stateExporter: 'stitchkit-application-snapshot/v1',
  },
  project: {
    productRelease: {
      unit: {
        shippingPaths: ['bun.lock', 'package.json', 'scripts', 'src'],
        versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
      },
    },
    branch: 'main',
    sshHost: 'release-host',
    stateDirectories: ['data', 'logs', 'runtime'],
    runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
  },
});
`;

/**
 * A packaged consumer that installs DevKit once, at its root, under a receipt signed by the origin
 * its machine approves, releases from its declaration alone: the installed `devkit-release` finds
 * the declaration, holds the installation to the pin, and resolves the project. A runner file left
 * beside the declaration is refused, because the generated runner would compete with it.
 */
export async function runPackagedDeclarationSmoke(consumerRoot: string): Promise<void> {
  const release = path.join(consumerRoot, 'scripts/release');
  await mkdir(release, { recursive: true });
  await writeFile(path.join(release, 'declaration.ts'), DECLARATION);
  try {
    const explained = await runInstalledCli(consumerRoot, 'devkit-release', ['explain']);
    if (explained.exitCode !== 0 || !explained.stdout.includes('"executionCapability"'))
      throw new Error(
        `Packed devkit-release did not explain the declaration (${explained.exitCode}): ${explained.stdout}\n${explained.stderr}`,
      );
    await writeFile(path.join(release, 'runner.ts'), '// a runner file left behind\n');
    const refused = await runInstalledCli(consumerRoot, 'devkit-release', ['explain']);
    if (refused.exitCode !== 1 || !refused.stderr.includes('release-runner-file-present'))
      throw new Error(
        `Packed devkit-release ran beside a runner file (${refused.exitCode}): ${refused.stdout}\n${refused.stderr}`,
      );
  } finally {
    await rm(release, { recursive: true, force: true });
  }
}
