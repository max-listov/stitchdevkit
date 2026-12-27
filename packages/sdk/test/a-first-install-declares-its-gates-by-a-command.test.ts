import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { writeGateDeclaration } from '../release/src/consumer-update/gate-declaration.ts';
import { runDevkitCli } from '../release/src/devkit-cli.ts';
import { ConsumerGateDeclarationSchema } from '../src/accountability/schemas.ts';
import {
  createConsumerInstallPlan,
  defaultConsumerInstallDeclaration,
  gateDeclarationCommand,
} from '../src/consumer-update/install.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

/*
 * A site without DevKit installs it with no file written by hand. The ownership of one root is
 * the default, and so is the gate: a repository with `check` and `test` scripts is verified by the
 * default gate `devkit verify --gate` derives from them, and no declaration is written for it. A
 * repository that gives no default gate stops before anything is written, says which script it
 * lacks, and names the command that writes a declaration from the scripts it has.
 */
test('a first installation without a gate declaration installs by the default gate, and is refused by name without one', async () => {
  const input = await createSuiteFixture(tempRoot);
  const scripts = {
    build: 'astro build',
    check: 'astro check',
    lint: 'biome check',
    test: 'bun test',
  };
  await rm(path.join(input.consumerRoot, '.devkit/gate.json'));
  const install = { ...input, declaration: defaultConsumerInstallDeclaration() };
  expect(install.declaration).toEqual(input.declaration);

  const { test: _test, ...withoutTest } = scripts;
  await writeFile(
    path.join(input.consumerRoot, 'package.json'),
    JSON.stringify({ name: 'site', private: true, scripts: withoutTest }),
  );
  await expect(createConsumerInstallPlan(install)).rejects.toThrow(
    `consumer-install-gate-declaration-missing: .devkit/gate.json is absent and package.json is missing required default gate script(s): test; add "test" to package.json scripts or declare .devkit/gate.json. A first installation is verified by the repository's gates: add the scripts, or write ${input.consumerRoot}/.devkit/gate.json, then install again: devkit gate-declaration '${input.consumerRoot}' --scripts check,lint`,
  );

  await writeFile(
    path.join(input.consumerRoot, 'package.json'),
    JSON.stringify({ name: 'site', private: true, scripts }),
  );
  expect((await applyPlanUnderTest(await createConsumerInstallPlan(install))).mode).toBe(
    'applied',
  );
  expect(
    await Bun.file(path.join(input.consumerRoot, '.devkit/gate.json')).exists(),
  ).toBe(false);
});

test('a first installation with a written gate declaration installs by it', async () => {
  const input = await createSuiteFixture(tempRoot);
  await writeFile(
    path.join(input.consumerRoot, 'package.json'),
    JSON.stringify({
      name: 'site',
      private: true,
      scripts: { check: 'astro check', lint: 'biome check' },
    }),
  );
  await rm(path.join(input.consumerRoot, '.devkit/gate.json'));
  const install = { ...input, declaration: defaultConsumerInstallDeclaration() };
  await expect(createConsumerInstallPlan(install)).rejects.toThrow(
    'consumer-install-gate-declaration-missing:',
  );
  const written = await writeGateDeclaration({
    root: input.consumerRoot,
    scripts: 'check,lint',
  });
  expect(written.commands).toEqual(['bun run check', 'bun run lint']);
  expect(
    ConsumerGateDeclarationSchema.parse(
      JSON.parse(
        await readFile(path.join(input.consumerRoot, '.devkit/gate.json'), 'utf8'),
      ),
    ).commands,
  ).toEqual(written.commands);
  expect((await applyPlanUnderTest(await createConsumerInstallPlan(install))).mode).toBe(
    'applied',
  );
});

test('the gate declaration is written only from scripts the package declares, and never over one', async () => {
  const root = await tempRoot('devkit-gate-declaration-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'site', scripts: { check: 'astro check' } }),
  );
  await expect(
    writeGateDeclaration({ root, scripts: 'check,lint' }),
  ).rejects.toMatchObject({
    code: 'gate-declaration-script-undeclared',
    message: `${root}/package.json declares no lint`,
  });
  await writeGateDeclaration({ root, scripts: 'check' });
  await expect(writeGateDeclaration({ root, scripts: 'check' })).rejects.toMatchObject({
    code: 'gate-declaration-exists',
  });
});

/* The command the refusal names is the command an operator types: its root and its scripts. */
test('devkit gate-declaration writes the file from the scripts the operator names', async () => {
  const root = await tempRoot('devkit-gate-declaration-cli-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'site',
      scripts: { check: 'astro check', lint: 'biome check' },
    }),
  );
  const output: string[] = [];
  const errors: string[] = [];
  const run = (args: string[]) =>
    runDevkitCli({
      args,
      stdout: (text) => output.push(text),
      stderr: (text) => errors.push(text),
    });
  expect(await run(['gate-declaration', root, '--scripts', 'check,lint'])).toBe(0);
  expect(
    ConsumerGateDeclarationSchema.parse(
      JSON.parse(await readFile(path.join(root, '.devkit/gate.json'), 'utf8')),
    ).commands,
  ).toEqual(['bun run check', 'bun run lint']);
  expect(output.join('')).toContain(path.join(root, '.devkit/gate.json'));
  /* A second run would replace the repository's policy: it is refused, and says so. */
  expect(await run(['gate-declaration', root, '--scripts', 'check'])).not.toBe(0);
  expect(errors.join('')).toContain(
    `gate-declaration-exists: ${path.join(root, '.devkit/gate.json')} is the repository's gate policy already`,
  );
});

/* A package.json that is not JSON is said as such, by the command and by the refusal of an install. */
test('a package.json that is not JSON is named, not met as a parse error', async () => {
  const root = await tempRoot('devkit-gate-declaration-broken-');
  await writeFile(path.join(root, 'package.json'), '{ "name": "site", ');
  await expect(writeGateDeclaration({ root, scripts: 'check' })).rejects.toMatchObject({
    code: 'gate-declaration-package-unreadable',
    message: `${root}/package.json is not JSON a package.json can be: the gates are its scripts`,
  });
  expect(await gateDeclarationCommand(root)).toBe(
    `devkit gate-declaration '${root}' --scripts <script>[,<script>…]`,
  );
});

/*
 * A package.json that is there and cannot be read as one — empty, a link the read does not follow —
 * is named with its reason, and a declaration that cannot be written names its path and cause:
 * the command never answers with a failure that says nothing.
 */
test('a package.json that cannot be read, and a declaration that cannot be written, are named', async () => {
  const empty = await tempRoot('devkit-gate-declaration-empty-');
  await writeFile(path.join(empty, 'package.json'), '');
  await expect(
    writeGateDeclaration({ root: empty, scripts: 'check' }),
  ).rejects.toMatchObject({
    code: 'gate-declaration-package-unreadable',
    message: `${empty}/package.json is not a regular file of 1 byte to 1 MiB: the gates are its scripts`,
  });

  const linked = await tempRoot('devkit-gate-declaration-linked-');
  const elsewhere = await tempRoot('devkit-gate-declaration-elsewhere-');
  await writeFile(
    path.join(elsewhere, 'package.json'),
    JSON.stringify({ scripts: { check: 'tsc' } }),
  );
  await symlink(path.join(elsewhere, 'package.json'), path.join(linked, 'package.json'));
  await expect(
    writeGateDeclaration({ root: linked, scripts: 'check' }),
  ).rejects.toMatchObject({
    code: 'gate-declaration-package-unreadable',
    message: `${linked}/package.json is a symbolic link, which is not followed: the gates are its scripts`,
  });
  expect(await gateDeclarationCommand(linked)).toBe(
    `devkit gate-declaration '${linked}' --scripts <script>[,<script>…]`,
  );

  const blocked = await tempRoot('devkit-gate-declaration-blocked-');
  await writeFile(
    path.join(blocked, 'package.json'),
    JSON.stringify({ scripts: { check: 'tsc' } }),
  );
  await writeFile(path.join(blocked, '.devkit'), 'a file where the directory goes');
  await expect(
    writeGateDeclaration({ root: blocked, scripts: 'check' }),
  ).rejects.toMatchObject({
    code: 'gate-declaration-unwritable',
  });
  await expect(writeGateDeclaration({ root: blocked, scripts: 'check' })).rejects.toThrow(
    `${blocked}/.devkit/gate.json cannot be written: `,
  );

  /* A directory where the file goes is no policy either: it cannot be written, and is not "already there". */
  const occupied = await tempRoot('devkit-gate-declaration-occupied-');
  await writeFile(
    path.join(occupied, 'package.json'),
    JSON.stringify({ scripts: { check: 'tsc' } }),
  );
  await mkdir(path.join(occupied, '.devkit/gate.json'), { recursive: true });
  await expect(
    writeGateDeclaration({ root: occupied, scripts: 'check' }),
  ).rejects.toMatchObject({
    code: 'gate-declaration-unwritable',
  });
});
