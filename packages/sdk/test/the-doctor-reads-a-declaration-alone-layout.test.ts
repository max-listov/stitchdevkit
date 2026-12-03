import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { doctorConsumer } from '../src/doctor.ts';
import { accountabilityConsumer } from './fixtures/accountability-consumer.ts';

/*
 * A project that releases from its declaration alone installs DevKit once, at its root: there is no
 * second install boundary to name its release by. `devkit-doctor` reads the layout of such a project
 * from its `release:check` (`devkit-release check`), and only then: a single-boundary project with
 * its own runner or its own check has no release layout of its own, and the doctor says nothing new
 * about it.
 */
const DECLARATION_SCRIPTS = {
  'quality:check': 'devkit-quality check',
  gate: 'bun run check',
  'release:check': 'devkit-release check',
  deploy: 'devkit-release deploy',
};

async function singleBoundaryConsumer(scripts: Record<string, string>) {
  const consumer = await accountabilityConsumer();
  const manifestPath = path.join(consumer.root, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, scripts })}\n`);
  await mkdir(path.join(consumer.root, 'scripts/release'), { recursive: true });
  await writeFile(
    path.join(consumer.root, 'scripts/release/declaration.ts'),
    'export const marker = 1;\n',
  );
  const layout = async () =>
    (
      await doctorConsumer({ root: consumer.root, publicKeyPem: consumer.publicKeyPem })
    ).checks
      .filter((check) => check.id.startsWith('layout'))
      .map(({ id, status, blocking }) => ({ id, status, blocking }));
  return { root: consumer.root, layout };
}

test('devkit-doctor reads a single install boundary with only a declaration as the canonical layout, and a runner left beside it as partial', async () => {
  const consumer = await singleBoundaryConsumer(DECLARATION_SCRIPTS);
  expect(await consumer.layout()).toEqual([
    { id: 'layout', status: 'passed', blocking: false },
  ]);
  await writeFile(
    path.join(consumer.root, 'scripts/release/runner.ts'),
    '// left behind\n',
  );
  expect(await consumer.layout()).toEqual([
    { id: 'layout-release-engine-partial', status: 'failed', blocking: true },
  ]);
}, 300_000);

test('devkit-doctor names the declaration a single-boundary devkit-release check needs', async () => {
  const consumer = await singleBoundaryConsumer(DECLARATION_SCRIPTS);
  await Bun.file(path.join(consumer.root, 'scripts/release/declaration.ts')).delete();
  expect(await consumer.layout()).toEqual([
    { id: 'layout-release-engine-partial', status: 'failed', blocking: true },
  ]);
}, 300_000);

test('a single-boundary project with its own runner or its own release:check gets no layout finding from devkit-doctor', async () => {
  for (const check of [
    'bun run release:prepare && bun scripts/release/runner.ts check',
    'bun scripts/release/runner.ts check && bun run smoke',
  ]) {
    const consumer = await singleBoundaryConsumer({ 'release:check': check });
    await writeFile(
      path.join(consumer.root, 'scripts/release/runner.ts'),
      '// its own runner\n',
    );
    expect(await consumer.layout()).toEqual([]);
  }
}, 300_000);
