import { expect } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { isParametrised, templateNames } from '../../quality/src/policy-plugins.ts';

const QUALITY = path.resolve(import.meta.dir, '../../quality');
const PROGRAM = `export {};
declare global { namespace PrismaJson { type Settings = { enabled: boolean }; } }
interface Speakers { merge(id: string): string }
declare const scope: { clients: { speakers: Speakers } };
const result = scope.clients.speakers.merge('speaker');
const settings: PrismaJson.Settings = { enabled: true };
// @ts-expect-error JSON typing must reject this value; permissive any would leave this directive unused.
const invalid: PrismaJson.Settings = { enabled: 'wrong' };
console.log(result, settings, invalid);
`;

/** A normal previous policy: the plugins the previous release shipped, in the root and in a shared config. */
export async function prepareQualityConsumer(root: string): Promise<void> {
  await mkdir(path.join(root, '.devkit/plugins'), { recursive: true });
  const plugins = templateNames(QUALITY).map((name) => {
    const template = Bun.file(path.join(QUALITY, 'plugins', name));
    return { name, template };
  });
  const paths: string[] = [];
  for (const { name, template } of plugins) {
    paths.push(
      isParametrised(await template.text())
        ? `./.devkit/plugins/${name}`
        : `./node_modules/stitchdevkit/quality/plugins/${name}`,
    );
  }
  await writeFile(
    path.join(root, 'biome.json'),
    JSON.stringify(
      {
        extends: [
          './node_modules/stitchdevkit/quality/configs/biome.json',
          './.devkit/plugins/restricted-imports.json',
          './config/biome-shared.jsonc',
        ],
        plugins: paths,
      },
      null,
      2,
    ),
  );
  await mkdir(path.join(root, 'config'), { recursive: true });
  await writeFile(
    path.join(root, 'config/biome-shared.jsonc'),
    `{
    // An inherited shared config travels with the root config.
    "formatter": { "indentStyle": "space" }
  }`,
  );
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'fixture/quality-consumer' },
      rules: {
        biomeProfile: 'strict',
        boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
        scan: { roots: ['quality-contract.ts'] },
      },
    }),
  );
  await writeFile(path.join(root, 'quality-contract.ts'), PROGRAM);
}

/** The installed CLI and emitted scanner, never source imports, judge the consumer. */
export async function assertInstalledQualityConsumer(root: string): Promise<void> {
  const cli = path.join(root, 'node_modules/stitchdevkit/quality/src/semantic-cli.js');
  await requireProcess(['bun', cli, 'plugins'], root);
  const fixture = path.join(root, 'quality-contract.ts');
  const [, formatted] = await Promise.all([
    requireProcess(['bun', cli, 'policy'], root),
    runProcess(
      [
        path.join(root, 'node_modules/.bin/biome'),
        'check',
        '--write',
        'quality-contract.ts',
      ],
      root,
    ),
  ]);
  expect(formatted.exitCode).toBe(0);
  await requireProcess(['bun', cli, 'scan', fixture], root);
  const valid = await readFile(fixture, 'utf8');
  try {
    await writeFile(
      fixture,
      `${valid}\nnamespace Runtime { export const running = true; }\n`,
    );
    const runtime = await runProcess(['bun', cli, 'scan', fixture], root);
    expect(runtime.exitCode).not.toBe(0);
    expect(runtime.stderr).toContain('ambient namespaces');
    await writeFile(
      fixture,
      `${valid}\nimport {z} from 'zod'; z.object({}).merge(z.object({}));\n`,
    );
    const legacy = await runProcess(['bun', cli, 'scan', fixture], root);
    expect(legacy.exitCode).not.toBe(0);
    expect(legacy.stderr).toContain('.extend(extension.shape)');
  } finally {
    await writeFile(fixture, valid);
  }
}
