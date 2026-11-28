import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ComponentGraphSchema } from '../../src/plan/component-plan.ts';
import type { LoopbackDeployFixture } from './loopback-host.ts';

/** A committed calendar consumer using only the public CLI and project contract. */
export async function configureCalendarCandidateFixture(host: LoopbackDeployFixture) {
  const manifest = path.join(host.projectRoot, 'package.json');
  const text = await readFile(manifest, 'utf8');
  await writeFile(
    manifest,
    text.replace(
      '"private": true,',
      '"private": true, "version": "2026.09.24.1", "release": { "kind": "patch", "audience": [], "migration": "" },',
    ),
  );
  await writeFile(
    path.join(host.projectRoot, 'CHANGELOG.md'),
    '# Changelog\n\n## 2026.09.24.1\n\nInitial calendar consumer delivery.\n',
  );
  const declaration = {
    registryFile: path.join(host.runtimeRoot, 'product-releases.json'),
    target: 'loopback',
    unit: {
      id: 'loopback',
      kind: 'application',
      manifest: 'package.json',
      tagPrefix: 'v',
      changelog: 'CHANGELOG.md',
      shippingPaths: ['scripts', 'bun.lock'],
      targets: ['loopback'],
      members: [],
      versionStrategy: { kind: 'calendar', timeZone: 'Asia/Novosibirsk' },
    },
  };
  const file = path.join(host.projectRoot, 'scripts/project.ts');
  const source = await readFile(file, 'utf8');
  await writeFile(
    file,
    source.replace('export const project =', 'const originalProject =') +
      `\nexport const project = defineReleaseProject({ ...originalProject, productRelease: ${JSON.stringify(declaration)} });\n`,
  );
  host.config.componentGraph = ComponentGraphSchema.parse({
    schemaVersion: 2,
    universalProbes: ['service-ready'],
    databaseInputs: [],
    components: [
      {
        id: 'backend',
        inputs: ['**'],
        dependencies: [],
        gates: ['service-gate'],
        builds: ['service-build'],
        outputs: ['build-output'],
        processes: ['service-api'],
        probes: [],
      },
      {
        id: 'web',
        inputs: ['web/**'],
        dependencies: [],
        gates: [],
        builds: [],
        outputs: [],
        processes: [],
        probes: [],
        publication: { kind: 'application', enabled: true, readiness: 'ready' },
      },
    ],
  });
}
