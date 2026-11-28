import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../test/fixtures/git.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import metadata from '../package.json';
import { typecheckedBy } from '../quality/test/fixtures/typescript-project.ts';
import { candidateGateProof } from '../src/accountability/attestation-check.ts';
import { verifySelf } from '../src/accountability/verify.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { readGateAttestation } from '../src/gate-attestation.ts';
import { accountabilityConsumer } from './fixtures/accountability-consumer.ts';

const QUALITY_CLI = path.resolve(import.meta.dir, '../quality/src/semantic-cli.ts');
const BIOME = path.resolve(import.meta.dir, '../../../node_modules/.bin/biome');
const QUALITY = `bun ${QUALITY_CLI} check`;

const PASSPORT = `${JSON.stringify({
  schemaVersion: 1,
  identity: { repositoryId: 'owner/fixture' },
  rules: { scan: { roots: ['src'] } },
})}\n`;
/** A passport that declares nothing to scan, which `check` refuses with exit 1. */
const UNSCANNED_PASSPORT = `${JSON.stringify({
  schemaVersion: 1,
  identity: { repositoryId: 'owner/fixture' },
})}\n`;

/** A directory Quality passes in: a passport declaring `src`, one clean file a tsconfig.json covers, and Biome when asked. */
async function qualityProject(
  directory: string,
  options: { passport?: string; biome?: boolean } = {},
): Promise<void> {
  await mkdir(path.join(directory, 'src'), { recursive: true });
  await writeFile(path.join(directory, 'src/index.ts'), 'export const value = 1;\n');
  await writeFile(path.join(directory, '.passport.json'), options.passport ?? PASSPORT);
  await typecheckedBy(directory, ['src/**/*.ts']);
  if (options.biome !== true) return;
  await mkdir(path.join(directory, 'node_modules/.bin'), { recursive: true });
  await symlink(BIOME, path.join(directory, 'node_modules/.bin/biome'));
  await writeFile(
    path.join(directory, 'biome.json'),
    JSON.stringify({
      root: true,
      formatter: { enabled: false },
      files: { includes: ['src/**'] },
    }),
  );
}

/**
 * A verifiable consumer whose root passes Quality and whose gate is `commands`. `workspaceScripts`
 * are the scripts of `packages/app`, a workspace that has a passport of its own; `scripts` are the root's.
 */
async function gateConsumer(input: {
  commands: string[];
  scripts?: Record<string, string>;
  workspaceScripts?: Record<string, string>;
  rootPassport?: string;
}) {
  const value = await accountabilityConsumer(input.commands);
  await writeFile(
    path.join(value.root, '.gitignore'),
    '.devkit/archives/\nnode_modules/\n',
  );
  const manifest = JSON.parse(
    await readFile(path.join(value.root, 'package.json'), 'utf8'),
  );
  await writeFile(
    path.join(value.root, 'package.json'),
    `${JSON.stringify({
      ...manifest,
      private: true,
      workspaces: ['packages/*'],
      scripts: input.scripts ?? {},
    })}\n`,
  );
  await qualityProject(value.root, {
    biome: true,
    ...(input.rootPassport === undefined ? {} : { passport: input.rootPassport }),
  });
  const app = path.join(value.root, 'packages/app');
  await qualityProject(app);
  await writeFile(
    path.join(app, 'package.json'),
    `${JSON.stringify({ name: 'app', private: true, scripts: input.workspaceScripts ?? {} })}\n`,
  );
  return value;
}

async function witnessOf(value: Awaited<ReturnType<typeof gateConsumer>>) {
  const attestation = await readGateAttestation(value.attestationPath);
  if (attestation === null) throw new Error('the gate left no attestation');
  return attestation.quality;
}

async function doctorQualityGate(value: Awaited<ReturnType<typeof gateConsumer>>) {
  const result = await doctorConsumer({
    root: value.root,
    publicKeyPem: value.publicKeyPem,
  });
  return result.checks.find((check) => check.id === 'quality-gate');
}

async function leftovers(value: Awaited<ReturnType<typeof gateConsumer>>) {
  return (await readdir(path.join(value.root, '.devkit'))).filter(
    (name) => name.endsWith('.run') || name.endsWith('.witness'),
  );
}

describe('the gate run witnesses Quality at the consumer root', () => {
  test('a Quality that passes at the root is witnessed with where, which release and which passport', async () => {
    const value = await gateConsumer({ commands: [QUALITY] });
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect(await witnessOf(value)).toEqual({
      witnessed: true,
      cwd: await realpath(value.root),
      version: metadata.version,
      passportDigest: createHash('sha256').update(PASSPORT).digest('hex'),
    });
    expect(await doctorQualityGate(value)).toMatchObject({
      status: 'passed',
      blocking: false,
      detail: expect.stringContaining(metadata.version),
    });
    /* The run record and the witnesses are the run's, not the tree's. */
    expect(await leftovers(value)).toEqual([]);
  }, 60_000);

  test('the attestation of a real gate run proves the commit that takes the tree it ran on', async () => {
    const value = await gateConsumer({ commands: [QUALITY] });
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    const proof = (candidate: string) =>
      candidateGateProof({
        root: value.root,
        candidate,
        devkitVersion: metadata.version,
      });
    const before = await git(value.root, 'rev-parse', 'HEAD');
    expect(await proof(before)).toMatchObject({ status: 'refused', code: 'uncommitted' });
    await git(value.root, 'add', '-A', '--', '.', ':(exclude).devkit/gates.json*');
    await commit(value.root, 'the tree the gate ran on');
    expect(await proof(await git(value.root, 'rev-parse', 'HEAD'))).toMatchObject({
      status: 'proven',
    });
  }, 60_000);

  const wrappers: Array<{
    name: string;
    commands: string[];
    scripts?: Record<string, string>;
    workspaceScripts?: Record<string, string>;
  }> = [
    {
      name: 'a task runner that strips the environment, around a nested shell',
      commands: [
        `env -i PATH="$PATH" HOME="$HOME" DEVKIT_REFUSE_REAL_NODE_ROOT=1 bash -c '${QUALITY}'`,
      ],
    },
    {
      name: 'a root script',
      commands: ['bun run quality:check'],
      scripts: { 'quality:check': QUALITY },
    },
    {
      name: 'a workspace dispatch whose script returns to the root, after another command',
      commands: ['bun run first', "bun --filter '*' root-quality"],
      scripts: { first: 'echo first' },
      workspaceScripts: { 'root-quality': `cd ../.. && ${QUALITY}` },
    },
    {
      name: 'a sequence, a redirect and an assignment that no script parser reads',
      commands: [`CI=1 ${QUALITY} > /dev/null 2>&1; test $? -eq 0`],
    },
  ];
  for (const wrapper of wrappers)
    test(`Quality reached through ${wrapper.name} is witnessed`, async () => {
      const value = await gateConsumer(wrapper);
      await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
      expect(await witnessOf(value)).toMatchObject({
        witnessed: true,
        cwd: await realpath(value.root),
      });
      expect(await doctorQualityGate(value)).toMatchObject({ status: 'passed' });
    }, 60_000);

  test('Quality that passes only inside a workspace is not the root Quality', async () => {
    const value = await gateConsumer({
      commands: ["bun --filter '*' check"],
      workspaceScripts: { check: QUALITY },
    });
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect(await witnessOf(value)).toEqual({ witnessed: false });
    expect(await doctorQualityGate(value)).toMatchObject({
      status: 'failed',
      blocking: false,
      detail: expect.stringContaining('not witnessed'),
    });
  }, 60_000);

  test('a Quality that failed is not witnessed, whatever the command around it answered', async () => {
    const value = await gateConsumer({
      commands: [`${QUALITY} || true`],
      rootPassport: UNSCANNED_PASSPORT,
    });
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect(await witnessOf(value)).toEqual({ witnessed: false });
    expect(await doctorQualityGate(value)).toMatchObject({ status: 'failed' });
  }, 60_000);

  test('a gate with no Quality at all is not witnessed', async () => {
    const value = await gateConsumer({ commands: ['echo no quality here'] });
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect(await witnessOf(value)).toEqual({ witnessed: false });
  }, 60_000);

  test('a tree that changed during the run leaves no attestation, and so no witness', async () => {
    const value = await gateConsumer({
      commands: [`${QUALITY} && echo moved > source.ts`],
    });
    await expect(
      verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem }),
    ).rejects.toThrow('gate-source-changed-during-run');
    expect(await readGateAttestation(value.attestationPath)).toBeNull();
    expect(await doctorQualityGate(value)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('cannot be established'),
    });
    expect(await leftovers(value)).toEqual([]);
  }, 60_000);

  test('Quality outside an active run writes nothing, before the gate and after it', async () => {
    const value = await gateConsumer({ commands: ['echo gate'] });
    expect((await runProcess(['bun', QUALITY_CLI, 'check'], value.root)).exitCode).toBe(
      0,
    );
    expect(await leftovers(value)).toEqual([]);
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    const attested = await readFile(value.attestationPath, 'utf8');
    expect((await runProcess(['bun', QUALITY_CLI, 'check'], value.root)).exitCode).toBe(
      0,
    );
    expect(await leftovers(value)).toEqual([]);
    expect(await readFile(value.attestationPath, 'utf8')).toBe(attested);
    expect(await witnessOf(value)).toEqual({ witnessed: false });
  }, 60_000);

  test('a witness a killed verifier left behind is not the next run witness', async () => {
    const value = await gateConsumer({ commands: ['echo gate'] });
    await writeFile(
      `${value.attestationPath}.lock.witness`,
      `${JSON.stringify({
        nonce: crypto.randomUUID(),
        cwd: await realpath(value.root),
        version: metadata.version,
        passportDigest: 'a'.repeat(64),
      })}\n`,
    );
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect(await witnessOf(value)).toEqual({ witnessed: false });
  }, 60_000);
});
