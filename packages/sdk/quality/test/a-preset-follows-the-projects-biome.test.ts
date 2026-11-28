import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import type { PolicyDeclaration } from '../src/policy-declaration.ts';
import { renderRestrictedImports } from '../src/policy-restricted-imports.ts';

/**
 * What the project's Biome says about the configuration it reads from this package.
 *
 * The project owns Biome, and its version moves on its own: a preset that pinned a schema URL
 * to the release this package was built with made every later patch print "the configuration
 * schema version does not match the CLI version" for each preset, in every lint run of every
 * consumer. The line is informational, so a gate passed through it and nobody read it. So the
 * shipped presets and the materialised restricted-imports carry no `$schema`, and the project's
 * Biome is asked directly, with the URL shape that caused it as the control that must still speak.
 */
const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const BIOME = path.resolve(devkitPackageRoot, '../../node_modules/.bin/biome');
const MISMATCH = 'The configuration schema version does not match the CLI version';

const DECLARATION: PolicyDeclaration = {
  biomeProfile: 'strict',
  deferred: {},
  boundaries: { uiPrimitives: ['src/ui'], mcpAdapter: [], apiPathPrefix: null },
};

async function shipped(): Promise<Array<{ name: string; text: string }>> {
  const presets = await Promise.all(
    ['biome.json', 'biome-core.json', 'biome-tailwind.json'].map(async (name) => ({
      name,
      text: await readFile(path.join(PACKAGE_ROOT, 'configs', name), 'utf8'),
    })),
  );
  return [
    ...presets,
    { name: 'restricted-imports.json', text: renderRestrictedImports(DECLARATION) },
  ];
}

/** The project's Biome checking one file of a project that extends `text` as its preset. */
async function diagnose(text: string): Promise<string> {
  const root = await tempRoot('devkit-preset-schema-');
  await writeFile(path.join(root, 'preset.json'), text);
  await writeFile(
    path.join(root, 'biome.json'),
    JSON.stringify({ root: true, extends: ['./preset.json'] }),
  );
  await writeFile(path.join(root, 'index.ts'), 'export const value = 1;\n');
  const { exitCode, stdout, stderr } = await runProcess(
    [BIOME, 'check', 'index.ts'],
    root,
    { timeoutMs: 60_000 },
  );
  const output = `${stdout}\n${stderr}`;
  expect(exitCode, output).toBe(0);
  return output;
}

test('no shipped Biome configuration names a schema version', async () => {
  for (const file of await shipped())
    expect(Object.keys(JSON.parse(file.text)), file.name).not.toContain('$schema');
});

test("the project's Biome reads every shipped configuration without a deserialize diagnostic", async () => {
  for (const file of await shipped()) {
    const output = await diagnose(file.text);
    expect(output, file.name).not.toContain('deserialize');
    expect(output, file.name).not.toContain(MISMATCH);
  }
});

test('a schema URL of another Biome release is what makes the mismatch speak', async () => {
  const [preset] = await shipped();
  if (!preset) throw new Error('the base preset is missing');
  const pinned = {
    $schema: 'https://biomejs.dev/schemas/2.0.0/schema.json',
    ...JSON.parse(preset.text),
  };
  expect(await diagnose(JSON.stringify(pinned))).toContain(MISMATCH);
});
