import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassportRepositoryIdentitySchema } from 'stitchdevkit/primitives';
import { PassportSchema } from 'stitchdevkit/quality/passport';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { RuntimeAttribution } from '../src/contract/runtime-attribution.ts';
import { runtimeProgramPath } from '../src/runtime/driver/program-path.ts';
import { parseShownUnits } from '../src/runtime/driver/systemd-ownership.ts';
import type { ObservedTargetSighting } from '../src/runtime/target/observed-targets.ts';
import {
  attributeRuntimeRepository,
  createRuntimeRepositoryReader,
  withRuntimeRepository,
} from '../src/runtime/target/repository.ts';
import { parseLaunchdServiceState } from '../src/supervisor/launchd-service-state.ts';

const temporaryRoot = temporaryRoots();
const passport = (repositoryId = 'example/application') =>
  JSON.stringify({
    schemaVersion: 1,
    identity: { repositoryId, project: 'application' },
  });
const sighting = (workingDirectory: string): ObservedTargetSighting => ({
  identity: 'same-name',
  status: 'running',
  workingDirectory,
  target: { kind: 'systemd', domain: 'system', osUid: null, unit: 'same-name.service' },
});
const unknown: RuntimeAttribution = { status: 'unknown', product: null, provenance: [] };

test('an aborted read cannot turn missing evidence into a successful absence', async () => {
  const root = await temporaryRoot('runtime-passport-abort-');
  const controller = new AbortController();
  controller.abort(new Error('cancelled-passport'));
  await expect(
    createRuntimeRepositoryReader(controller.signal)(
      sighting(path.join(root, 'missing')),
    ),
  ).rejects.toThrow('cancelled-passport');
});

test('nearest passport attributes a copy without git, without granting a product or control', async () => {
  const root = await temporaryRoot('runtime-passport-');
  await mkdir(path.join(root, 'nested'), { recursive: true });
  await writeFile(path.join(root, '.passport.json'), passport());
  const read = createRuntimeRepositoryReader(new AbortController().signal);
  const evidence = await read(sighting(path.join(root, 'nested')));
  const result = withRuntimeRepository(unknown, evidence);
  expect(result.status).toBe('repository');
  expect(result.product).toBeNull();
  expect(result.repository?.identity.repositoryId).toBe('example/application');
  expect(result.provenance[0]?.source).toBe('repository-passport');
  await writeFile(path.join(root, 'nested', '.passport.json'), passport('example/child'));
  const nextRead = createRuntimeRepositoryReader(new AbortController().signal);
  expect(
    (await nextRead(sighting(path.join(root, 'nested'))))?.identity.repositoryId,
  ).toBe('example/child');
});

test('a name alone, a missing checkout and a nested git repository without passport do not inherit ownership', async () => {
  const root = await temporaryRoot('runtime-passport-boundary-');
  await writeFile(path.join(root, '.passport.json'), passport());
  const child = path.join(root, 'child');
  await mkdir(path.join(child, '.git'), { recursive: true });
  const read = createRuntimeRepositoryReader(new AbortController().signal);
  expect(await read(sighting(child))).toBeNull();
  expect(await read(sighting(path.join(root, 'missing')))).toBeNull();
  const { workingDirectory: _cwd, ...noDirectory } = sighting(root);
  expect(await read(noDirectory)).toBeNull();
});

test('actual cwd symlink resolves, but a symlink or damaged passport is refused', async () => {
  const root = await temporaryRoot('runtime-passport-links-');
  const checkout = path.join(root, 'checkout');
  await mkdir(checkout);
  await writeFile(path.join(checkout, '.passport.json'), passport());
  await symlink(checkout, path.join(root, 'current'));
  const read = createRuntimeRepositoryReader(new AbortController().signal);
  expect((await read(sighting(path.join(root, 'current'))))?.root).toBe(checkout);
  const foreign = path.join(root, 'foreign');
  await mkdir(foreign);
  await symlink(
    path.join(checkout, '.passport.json'),
    path.join(foreign, '.passport.json'),
  );
  await expect(read(sighting(foreign))).rejects.toThrow();
  const damaged = path.join(root, 'damaged');
  await mkdir(damaged);
  await writeFile(
    path.join(damaged, '.passport.json'),
    JSON.stringify({ schemaVersion: 2, identity: { repositoryId: 'example/invalid' } }),
  );
  await expect(read(sighting(damaged))).rejects.toThrow(
    'runtime repository passport is invalid',
  );
});

test('explicit declaration wins and a mismatching passport stays visible', async () => {
  const root = await temporaryRoot('runtime-passport-priority-');
  await writeFile(path.join(root, '.passport.json'), passport());
  const evidence = await createRuntimeRepositoryReader(new AbortController().signal)(
    sighting(root),
  );
  const declared: RuntimeAttribution = {
    status: 'declared',
    product: {
      repositoryId: 'example/declared',
      identity: {
        schemaVersion: 1,
        projectId: 'declared',
        deploymentId: 'deployment',
        environment: 'development',
      },
      role: 'main',
      releaseSha: null,
    },
    provenance: [
      {
        source: 'runtime-definition',
        identity: 'definition/action',
        revision: 1,
      },
    ],
  };
  const result = withRuntimeRepository(declared, evidence);
  expect(result.product).toEqual(declared.product);
  expect(result.status).toBe('declared');
  expect(result.repository?.matchesDeclaration).toBe(false);
  const invalid = path.join(root, 'invalid');
  await mkdir(invalid);
  await writeFile(path.join(invalid, '.passport.json'), 'invalid');
  const signal = new AbortController().signal;
  const refused = await attributeRuntimeRepository(
    declared,
    createRuntimeRepositoryReader(signal),
    sighting(invalid),
    signal,
  );
  expect(refused.product).toEqual(declared.product);
  expect(refused.repositoryFinding).toBe('repository-passport-unavailable');
});

test('systemd and launchd report the working directory and a direct interpreted script, never a flag argument', () => {
  const units = parseShownUnits(
    'Id=example.service\nWorkingDirectory=/work/application\nExecStart={ path=/usr/bin/bun ; argv[]=/usr/bin/bun run /work/application/main.ts ; ignore_errors=no ; }',
  );
  expect(units.get('example.service')?.workingDirectory).toBe('/work/application');
  expect(units.get('example.service')?.program).toBe('/work/application/main.ts');
  const launchd = parseLaunchdServiceState(
    'gui/501/example = {\nworking directory = /work/application\nprogram = /usr/bin/node\narguments = {\n/usr/bin/node\n/work/application/main.js\n}\n}',
  );
  expect(launchd.workingDirectory).toBe('/work/application');
  expect(runtimeProgramPath(launchd.program ?? '', launchd.arguments)).toBe(
    '/work/application/main.js',
  );
  expect(
    runtimeProgramPath('/usr/bin/bun', ['/usr/bin/bun', '--cwd', '/foreign/config']),
  ).toBe('/usr/bin/bun');
  expect(runtimeProgramPath('/bin/sh', ['/bin/sh', '-c', '/foreign/command'])).toBe(
    '/bin/sh',
  );
});

test('executable and compose paths share the same reader; oversized passports do not allocate an unbounded read', async () => {
  const root = await temporaryRoot('runtime-passport-program-');
  await writeFile(path.join(root, '.passport.json'), passport());
  const program = path.join(root, 'main.js');
  await writeFile(program, '');
  const { workingDirectory: _cwd, ...target } = sighting(root);
  const read = createRuntimeRepositoryReader(new AbortController().signal);
  expect((await read({ ...target, program }))?.root).toBe(root);
  expect((await read({ ...target, compose: { workingDirectory: root } }))?.root).toBe(
    root,
  );
  const oversized = path.join(root, 'oversized');
  await mkdir(oversized);
  await writeFile(path.join(oversized, '.passport.json'), ' '.repeat(1_048_577));
  await expect(read(sighting(oversized))).rejects.toThrow();
});

test('portable passport identity and its full document owner agree on identity facts', () => {
  const identities = [
    { repositoryId: 'example/product' },
    {
      repositoryId: 'example/product',
      project: 'product',
      productName: 'Product',
      supersededBy: 'example/next',
      policy: 'own-private',
    },
    { repositoryId: 'example/product', project: 'wrong/key' },
    { repositoryId: 'example/product', productName: 'Product' },
    { repositoryId: 'example/product', project: 'product', productName: 'product' },
    { repositoryId: 'product', project: 'product' },
    { repositoryId: 'example/product', supersededBy: 'example/product' },
    { repositoryId: '' },
    { repositoryId: 'x'.repeat(201) },
  ];
  for (const identity of identities) {
    const portable = PassportRepositoryIdentitySchema.safeParse(identity);
    const full = PassportSchema.safeParse({ schemaVersion: 1, identity });
    expect(portable.success).toBe(full.success);
    if (portable.success && full.success) {
      const { repositoryId, project, productName, supersededBy } = full.data.identity;
      expect(portable.data).toEqual({
        repositoryId,
        ...(project ? { project } : {}),
        ...(productName ? { productName } : {}),
        ...(supersededBy ? { supersededBy } : {}),
      });
    }
  }
});
