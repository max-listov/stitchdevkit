import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  inspectQualityPassport,
  shadowedNodeCommandsCheck,
} from '../src/doctor-project-checks.ts';

const tempRoot = temporaryRoots();

async function consumer(input: { scripts: Record<string, string> }) {
  const root = await tempRoot('devkit-doctor-leftovers-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ scripts: input.scripts }),
  );
  return root;
}

test("a script that calls a node program is named when the project's own .bin still holds a copy of it", async () => {
  const root = await consumer({
    scripts: {
      'devkit:status': 'devkit update --check',
      lint: 'devkit-quality check',
    },
  });
  expect(await shadowedNodeCommandsCheck(root)).toMatchObject({ status: 'passed' });
  await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
  await writeFile(path.join(root, 'node_modules/.bin/devkit'), '#!/bin/sh\n');
  const check = await shadowedNodeCommandsCheck(root);
  expect(check).toMatchObject({
    id: 'shadowed-node-commands',
    status: 'failed',
    blocking: false,
  });
  expect(check.detail).toContain('devkit (scripts: devkit:status)');
  expect(check.detail).toContain('bun install');
  /* The control: a copy that no script calls is not a finding. */
  await writeFile(path.join(root, 'node_modules/.bin/apps'), '#!/bin/sh\n');
  expect((await shadowedNodeCommandsCheck(root)).detail).not.toContain('apps (');
});

test('a passport that declares no directories to scan is named, and one that does passes', async () => {
  const bare = await tempRoot('devkit-passport-');
  await writeFile(
    path.join(bare, '.passport.json'),
    JSON.stringify({ schemaVersion: 1, rules: {} }),
  );
  const refused = (await inspectQualityPassport(bare)).check;
  expect(refused).toMatchObject({
    id: 'quality-passport',
    status: 'failed',
    blocking: true,
  });
  expect(refused?.detail).toContain('rules.scan.roots');

  const current = await tempRoot('devkit-passport-');
  await writeFile(
    path.join(current, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      rules: { scan: { roots: ['src'] }, deferred: {} },
    }),
  );
  expect((await inspectQualityPassport(current)).check).toMatchObject({
    status: 'passed',
  });
  /* A project with no passport has nothing to judge here. */
  expect(
    (await inspectQualityPassport(await tempRoot('devkit-passport-'))).check,
  ).toBeNull();

  /* Minimal public/client source passport (identity + presentation, no rules/layout/source) passes. */
  const minimal = await tempRoot('devkit-passport-minimal-');
  await writeFile(
    path.join(minimal, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/client-app',
        project: 'client-app',
        productName: 'Example Client App',
      },
      presentation: {
        version: 1,
        icon: 'heroicons:building-office-2',
        asset: 'assets/brand/avatar.webp',
      },
    }),
  );
  const minimalCheck = (await inspectQualityPassport(minimal)).check;
  expect(minimalCheck).toMatchObject({ id: 'quality-passport', status: 'passed' });
  expect(minimalCheck?.detail).toContain('minimal identity/presentation passport');

  /* Negative controls: own-private without rules.scan.roots, forbidden client-source policy, and invalid schema still fail blocking. */
  const ownPrivate = await tempRoot('devkit-passport-own-private-');
  await writeFile(
    path.join(ownPrivate, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/internal-app',
        policy: 'own-private',
      },
    }),
  );
  expect((await inspectQualityPassport(ownPrivate)).check).toMatchObject({
    id: 'quality-passport',
    status: 'failed',
    blocking: true,
  });

  const forbiddenClientSource = await tempRoot('devkit-passport-client-source-');
  await writeFile(
    path.join(forbiddenClientSource, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/client-app',
        policy: 'client-source',
      },
    }),
  );
  expect((await inspectQualityPassport(forbiddenClientSource)).check).toMatchObject({
    id: 'quality-passport',
    status: 'failed',
    blocking: true,
  });

  const invalidMinimal = await tempRoot('devkit-passport-invalid-');
  await writeFile(
    path.join(invalidMinimal, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: '' },
    }),
  );
  expect((await inspectQualityPassport(invalidMinimal)).check).toMatchObject({
    id: 'quality-passport',
    status: 'failed',
    blocking: true,
  });

  const unknownKeyMinimal = await tempRoot('devkit-passport-unknown-key-');
  await writeFile(
    path.join(unknownKeyMinimal, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/client-app' },
      unexpectedKey: true,
    }),
  );
  expect((await inspectQualityPassport(unknownKeyMinimal)).check).toMatchObject({
    id: 'quality-passport',
    status: 'failed',
    blocking: true,
  });
});
