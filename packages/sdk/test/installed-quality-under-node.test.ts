import { expect } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { installedSdkConsumer } from './fixtures/installed-sdk-consumer.ts';

const tempRoot = temporaryRoots();
const nodeTest = testRequiring(missingFrom(needs.node()));

/** A rule whose text depends on the project's boundaries, so it is materialised into the project. */
const PARAMETRISED_RULE = 'no-raw-ui-primitives.grit';

/** Imports every JavaScript `/quality` export of the installed package, plus whatever it is asked to. */
const LOAD_EXPORTS = `
import { readFile } from 'node:fs/promises';
const manifest = JSON.parse(
  await readFile(new URL('./node_modules/stitchdevkit/package.json', import.meta.url), 'utf8'),
);
const javascript = ([key, target]) => {
  const file = typeof target === 'string' ? target : target.default;
  return !key.includes('*') && typeof file === 'string' && file.endsWith('.js');
};
const specifiers = [
  ...Object.entries(manifest.exports)
    .filter(([key]) => key === './quality' || key.startsWith('./quality/'))
    .filter(javascript)
    .map(([key]) => 'stitchdevkit' + key.slice(1)),
  ...process.argv.slice(2),
];
const failures = [];
for (const specifier of specifiers) {
  try {
    await import(specifier);
  } catch (error) {
    failures.push({ specifier, code: error.code ?? error.name });
  }
}
console.log(JSON.stringify({ checked: specifiers.length, failures }));
`;

/** The public verdict API on a project that declares a policy: this is where the package root defaults. */
const REPORT = `
import { evaluateQuality } from 'stitchdevkit/quality';
const verdict = await evaluateQuality({ root: process.cwd() });
console.log(JSON.stringify({
  scanned: verdict.scannedFiles,
  blocking: verdict.blockingFindings.length,
  deferred: verdict.deferredRules,
}));
`;

const LoadedSchema = z.object({
  checked: z.number().int().positive(),
  failures: z.array(z.object({ specifier: z.string(), code: z.string() })),
});
const ReportedSchema = z.object({
  scanned: z.number().int().positive(),
  blocking: z.number().int().nonnegative(),
  deferred: z.array(z.string()),
});

async function installedConsumer(): Promise<string> {
  // A monorepo root: the source identity asks whether the SDK is one of its workspaces.
  const { consumer } = await installedSdkConsumer(tempRoot, {
    workspaces: ['packages/*'],
  });
  await mkdir(path.join(consumer, 'src'), { recursive: true });
  await writeFile(path.join(consumer, 'src/a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(consumer, 'load-exports.mjs'), LOAD_EXPORTS);
  await writeFile(path.join(consumer, 'report.mjs'), REPORT);
  await writeFile(
    path.join(consumer, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture' },
      rules: {
        biomeProfile: 'strict',
        boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
        scan: { roots: ['src'] },
      },
    })}\n`,
  );
  await writeFile(
    path.join(consumer, 'biome.json'),
    JSON.stringify({ plugins: [`./.devkit/plugins/${PARAMETRISED_RULE}`] }),
  );
  // The rules reach the project the way a consumer gets them: from the installed command.
  await requireProcess(
    [
      'bun',
      'node_modules/stitchdevkit/quality/src/semantic-cli.js',
      'plugins',
      '.devkit/plugins',
    ],
    consumer,
  );
  return consumer;
}

nodeTest(
  'the installed Quality API loads under Node, and grades exactly as under Bun',
  async () => {
    const consumer = await installedConsumer();
    const node = Bun.which('node');
    if (node === null) throw new Error('node-required');

    const loaded = LoadedSchema.parse(
      JSON.parse(await requireProcess([node, 'load-exports.mjs'], consumer)),
    );
    expect(loaded.failures).toEqual([]);
    expect(loaded.checked).toBeGreaterThanOrEqual(6);

    // The same probe reports a failure when there is one: an export the package does not have.
    const missing = LoadedSchema.parse(
      JSON.parse(
        await requireProcess(
          [node, 'load-exports.mjs', 'stitchdevkit/quality/no-such-entry'],
          consumer,
        ),
      ),
    );
    expect(missing.failures).toEqual([
      {
        specifier: 'stitchdevkit/quality/no-such-entry',
        code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
      },
    ]);

    const underNode = ReportedSchema.parse(
      JSON.parse(await requireProcess([node, 'report.mjs'], consumer)),
    );
    expect(underNode.blocking).toBe(0);

    const underBun = ReportedSchema.parse(
      JSON.parse(await requireProcess([process.execPath, 'report.mjs'], consumer)),
    );
    expect(underBun).toEqual(underNode);

    // A materialised rule from another suite is refused under Node too, naming the command.
    await writeFile(
      path.join(consumer, '.devkit/plugins', PARAMETRISED_RULE),
      'language js\n`previous suite` => `.`\n',
    );
    const stale = await runProcess([node, 'report.mjs'], consumer);
    expect(stale.exitCode).not.toBe(0);
    expect(stale.stderr).toContain('devkit-quality plugins .devkit/plugins');
  },
  120_000,
);
