import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runProcessSync } from '../../../../../test/fixtures/run-process.ts';

/** Two real published package graphs, including their native assets and peer dependency. */
export async function mixedStitchkit(root: string, currentVersion = '0.104.1') {
  const graph = path.join(root, 'graph');
  await mkdir(graph);
  await writeFile(
    path.join(graph, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: {
        stitchkit: currentVersion,
        'previous-stitchkit': 'npm:stitchkit@0.104.0',
        zod: '4.6.5',
      },
    }),
  );
  const installed = runProcessSync(
    ['bun', 'install', '--ignore-scripts', '--prefer-offline'],
    graph,
    { timeoutMs: 60_000 },
  );
  if (installed.exitCode !== 0)
    throw new Error(installed.stderr || 'Mixed package graph install failed');
  for (const { name, version } of [
    { name: 'stitchkit', version: currentVersion },
    { name: 'previous-stitchkit', version: '0.104.0' },
  ]) {
    const manifest = z
      .object({ name: z.literal('stitchkit'), version: z.string() })
      .parse(
        JSON.parse(
          await readFile(path.join(graph, 'node_modules', name, 'package.json'), 'utf8'),
        ),
      );
    if (manifest.version !== version) throw new Error('Mixed package version drift');
  }
  const files = [
    Bun.resolveSync('stitchkit/files', graph),
    Bun.resolveSync('previous-stitchkit/files', graph),
  ];
  if (files[0] === files[1]) throw new Error('Mixed package copies collapsed');
  const imports = files
    .map(
      (file, index) =>
        `import {withExclusiveLock as lock${index}} from ${JSON.stringify(file)};`,
    )
    .join('\n');
  return { graph, files, imports, locks: '[lock0,lock1]' };
}
