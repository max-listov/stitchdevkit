import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { environmentExampleCheck } from '../src/doctor-env-example-check.ts';

const tempRoot = temporaryRoots();

function declaration(names: readonly string[]): string {
  return JSON.stringify({
    schemaVersion: 2,
    kind: 'application',
    identity: { slug: 'fixture', name: 'Fixture', description: { en: 'Fixture' } },
    roles: [
      {
        name: 'worker',
        commands: {
          development: { executable: 'bun', args: ['worker.ts'] },
          production: { executable: 'bun', args: ['worker.ts'] },
        },
        drainFloorMs: 0,
      },
    ],
    build: {
      command: { executable: 'bun', args: ['run', 'build'] },
      artifacts: ['dist'],
    },
    requires: [],
    release: {},
    env: {
      variables: names.map((name) => ({
        name,
        shape: 'string',
        required: true,
        secret: false,
      })),
    },
  });
}

async function project(input: {
  declaration?: string;
  example?: string;
}): Promise<string> {
  const root = await tempRoot('env-example-');
  if (input.declaration !== undefined)
    await writeFile(path.join(root, 'project.json'), input.declaration);
  if (input.example !== undefined)
    await writeFile(path.join(root, '.env.example'), input.example);
  return root;
}

test('an example that names exactly the declared variables passes', async () => {
  const root = await project({
    declaration: declaration(['DATABASE_URL', 'PASSWORD']),
    example: "# copy to .env\nDATABASE_URL=\nPASSWORD='change me'\n",
  });
  expect(await environmentExampleCheck(root)).toEqual({
    id: 'env-example',
    status: 'passed',
    blocking: true,
    detail: '.env.example names the 2 variable(s) project.json declares',
  });
});

test('an example that lacks a declared variable or names an undeclared one is a blocking failure naming both', async () => {
  const root = await project({
    declaration: declaration(['DATABASE_URL', 'PASSWORD']),
    example: 'DATABASE_URL=\nLEFTOVER=\n',
  });
  expect(await environmentExampleCheck(root)).toEqual({
    id: 'env-example',
    status: 'failed',
    blocking: true,
    detail:
      '.env.example lacks PASSWORD declared in project.json; .env.example names LEFTOVER, which project.json does not declare',
  });
});

test('an example is read by the application grammar, so a line it refuses is refused here by its number', async () => {
  const root = await project({
    declaration: declaration(['PASSWORD']),
    example: 'PASSWORD=ab#cd\n',
  });
  const check = await environmentExampleCheck(root);
  expect(check?.status).toBe('failed');
  expect(check?.detail).toBe(
    'environment-content-syntax-error: .env.example line 1: quote a value that contains #',
  );
});

test('a declared project without an example fails, and a project with no declaration is not judged', async () => {
  expect(
    await environmentExampleCheck(
      await project({ declaration: declaration(['PASSWORD']) }),
    ),
  ).toEqual({
    id: 'env-example',
    status: 'failed',
    blocking: true,
    detail: '.env.example is missing; project.json declares PASSWORD',
  });
  expect(
    (await environmentExampleCheck(await project({ declaration: declaration([]) })))
      ?.status,
  ).toBe('passed');
  expect(
    await environmentExampleCheck(await project({ example: 'ANYTHING=\n' })),
  ).toBeNull();
  expect(
    (
      await environmentExampleCheck(
        await project({ declaration: '{"schemaVersion": 99}' }),
      )
    )?.detail,
  ).toContain('project-declaration-invalid');
  expect(
    (
      await environmentExampleCheck(
        await project({ declaration: '{"schemaVersion": 1}' }),
      )
    )?.detail,
  ).toContain('project-declaration-invalid');
});

test('a schemaVersion 2 declaration with secret flags and number shape is checked by variable name', async () => {
  const v2 = JSON.stringify({
    schemaVersion: 2,
    kind: 'application',
    identity: { slug: 'fixture', name: 'Fixture', description: { en: 'Fixture' } },
    roles: [
      {
        name: 'worker',
        commands: {
          development: { executable: 'bun', args: ['worker.ts'] },
          production: { executable: 'bun', args: ['worker.ts'] },
        },
        drainFloorMs: 0,
      },
    ],
    build: {
      command: { executable: 'bun', args: ['run', 'build'] },
      artifacts: ['dist'],
    },
    requires: [],
    release: {},
    env: {
      variables: [
        { name: 'SESSION_SIGNING', shape: 'string', required: true, secret: true },
        { name: 'SAMPLE_RATE', shape: 'number', required: false, secret: false },
      ],
    },
  });
  expect(
    await environmentExampleCheck(
      await project({ declaration: v2, example: 'SESSION_SIGNING=\nSAMPLE_RATE=0.25\n' }),
    ),
  ).toEqual({
    id: 'env-example',
    status: 'passed',
    blocking: true,
    detail: '.env.example names the 2 variable(s) project.json declares',
  });
  expect(
    await environmentExampleCheck(
      await project({ declaration: v2, example: 'SESSION_SIGNING=\n' }),
    ),
  ).toEqual({
    id: 'env-example',
    status: 'failed',
    blocking: true,
    detail: '.env.example lacks SAMPLE_RATE declared in project.json',
  });
});
