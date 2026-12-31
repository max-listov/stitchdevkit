import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../test/fixtures/git.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import metadata from '../package.json';
import { typecheckedBy } from '../quality/test/fixtures/typescript-project.ts';
import { assertNamingGateProven } from '../release/src/deployment/candidate.ts';
import { candidateGateProof } from '../src/accountability/attestation-check.ts';
import { verifySelf } from '../src/accountability/verify.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { readGateAttestation } from '../src/gate-attestation.ts';
import { accountabilityConsumer } from './fixtures/accountability-consumer.ts';

const QUALITY_CLI = path.resolve(import.meta.dir, '../quality/src/semantic-cli.ts');
const BIOME = path.resolve(import.meta.dir, '../../../node_modules/.bin/biome');
const QUALITY = `bun ${QUALITY_CLI} check`;
/**
 * The same command for a script of the project. The check reads `package.json`, and refuses the home folder this
 * checkout may lie in, so the manifest names a link inside the project.
 */
const QUALITY_LINK = 'node_modules/quality-cli.ts';
const QUALITY_SCRIPT = `bun ${QUALITY_LINK} check`;

const PASSPORT = `${JSON.stringify({
  schemaVersion: 1,
  identity: { repositoryId: 'owner/fixture' },
  rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
})}\n`;
/** The passport of a root that holds `packages/app`, a workspace judged by its own passport. */
const ROOT_PASSPORT = `${JSON.stringify({
  schemaVersion: 1,
  identity: { repositoryId: 'owner/fixture' },
  rules: {
    noBiomeProfile: 'a fixture',
    scan: {
      roots: ['src'],
      outside: [{ path: 'packages/app', reason: 'its own passport judges it' }],
    },
  },
})}\n`;
/** A rules-bearing passport that declares nothing to scan, which `check` refuses with exit 1. */
const UNSCANNED_PASSPORT = `${JSON.stringify({
  schemaVersion: 1,
  identity: { repositoryId: 'owner/fixture' },
  rules: {},
})}\n`;
/** A minimal client/public source passport with identity + presentation and no local quality rules. */
const MINIMAL_CLIENT_PASSPORT = `${JSON.stringify({
  schemaVersion: 1,
  identity: {
    repositoryId: 'owner/client-fixture',
    project: 'client-fixture',
    productName: 'Client Fixture',
  },
  presentation: {
    version: 1,
    icon: 'heroicons:building-office-2',
  },
})}\n`;
/** An own-private passport without rules.scan.roots, which must still require a root Quality witness. */
const OWN_PRIVATE_UNSCANNED_PASSPORT = `${JSON.stringify({
  schemaVersion: 1,
  identity: {
    repositoryId: 'owner/internal-fixture',
    policy: 'own-private',
  },
})}\n`;

/** A directory Quality passes in: a passport declaring `src`, one clean file a tsconfig.json covers, and Biome when asked. */
async function qualityProject(
  directory: string,
  options: { passport?: string; biome?: boolean } = {},
): Promise<void> {
  await mkdir(path.join(directory, 'src'), { recursive: true });
  await writeFile(path.join(directory, 'src/index.ts'), 'console.log(1);\n');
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
    passport: input.rootPassport ?? ROOT_PASSPORT,
  });
  await symlink(QUALITY_CLI, path.join(value.root, QUALITY_LINK));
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
      passportDigest: createHash('sha256').update(ROOT_PASSPORT).digest('hex'),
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
      scripts: { 'quality:check': QUALITY_SCRIPT },
    },
    {
      name: 'a workspace dispatch whose script returns to the root, after another command',
      commands: ['bun run first', "bun --filter '*' root-quality"],
      scripts: { first: 'echo first' },
      workspaceScripts: { 'root-quality': `cd ../.. && ${QUALITY_SCRIPT}` },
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
      workspaceScripts: { check: `bun ../../${QUALITY_LINK} check` },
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

  test('a minimal client passport passes doctor quality-gate once devkit verify passes, while own-private and rules-bearing passports still fail without a Quality witness', async () => {
    const minimal = await gateConsumer({
      commands: ['echo client gate'],
      scripts: { verify: 'devkit-verify --gate .' },
      rootPassport: MINIMAL_CLIENT_PASSPORT,
    });
    await writeFile(path.join(minimal.root, 'bun.lock'), '{}\n');
    /* Before devkit verify runs, even a minimal passport fails quality-gate because no current attestation exists. */
    const beforeVerify = await doctorConsumer({
      root: minimal.root,
      publicKeyPem: minimal.publicKeyPem,
    });
    expect(
      beforeVerify.checks.find((check) => check.id === 'quality-gate'),
    ).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('cannot be established'),
    });

    await verifySelf({ root: minimal.root, publicKeyPem: minimal.publicKeyPem });
    expect(await witnessOf(minimal)).toEqual({ witnessed: false });
    const minimalDoctor = await doctorConsumer({
      root: minimal.root,
      publicKeyPem: minimal.publicKeyPem,
    });
    expect(
      minimalDoctor.checks.find((check) => check.id === 'quality-passport'),
    ).toMatchObject({ status: 'passed' });
    expect(
      minimalDoctor.checks.find((check) => check.id === 'quality-gate'),
    ).toMatchObject({
      status: 'passed',
      blocking: false,
      detail: expect.stringContaining('minimal identity/presentation passport'),
    });
    expect(
      minimalDoctor.checks.filter(
        (check) => check.status === 'failed' && check.id !== 'sdk-dependencies',
      ),
    ).toEqual([]);
    /* Commit the verified minimal-passport tree: candidateGateProof and assertNamingGateProven both pass. */
    await git(minimal.root, 'add', '-A', '--', '.', ':(exclude).devkit/gates.json*');
    await commit(minimal.root, 'verified minimal client passport');
    const minimalHead = await git(minimal.root, 'rev-parse', 'HEAD');
    expect(
      await candidateGateProof({
        root: minimal.root,
        candidate: minimalHead,
        devkitVersion: metadata.version,
      }),
    ).toMatchObject({ status: 'proven', candidate: minimalHead });
    expect(
      await candidateGateProof({
        root: minimal.root,
        candidate: minimalHead,
        devkitVersion: '0.0.1',
      }),
    ).toMatchObject({ status: 'refused', code: 'devkit-changed' });
    await expect(
      assertNamingGateProven(minimal.root, [minimalHead]),
    ).resolves.toBeUndefined();

    /* Steps-based gate on minimal client passport also records stepResults + devkitVersion and proves HEAD. */
    const minimalSteps = await gateConsumer({
      commands: ['echo step check'],
      scripts: { verify: 'devkit-verify --gate .' },
      rootPassport: MINIMAL_CLIENT_PASSPORT,
    });
    await writeFile(
      path.join(minimalSteps.root, '.devkit/gate.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        steps: [{ name: 'check', command: 'echo step check' }],
        impact: { excludedPaths: ['docs/**'] },
      })}\n`,
    );
    await writeFile(path.join(minimalSteps.root, 'bun.lock'), '{}\n');
    await git(minimalSteps.root, 'add', '-A', '--', '.', ':(exclude).devkit/gates.json*');
    await commit(minimalSteps.root, 'minimal client passport with steps gate');
    const minimalStepsHead = await git(minimalSteps.root, 'rev-parse', 'HEAD');
    await verifySelf({
      root: minimalSteps.root,
      publicKeyPem: minimalSteps.publicKeyPem,
    });
    expect(await witnessOf(minimalSteps)).toEqual({ witnessed: false });
    await expect(
      assertNamingGateProven(minimalSteps.root, [minimalStepsHead]),
    ).resolves.toBeUndefined();

    /* Negative control 1: own-private without rules still requires both rules.scan.roots and a Quality witness. */
    const ownPrivate = await gateConsumer({
      commands: ['echo internal gate'],
      scripts: { verify: 'devkit-verify --gate .' },
      rootPassport: OWN_PRIVATE_UNSCANNED_PASSPORT,
    });
    await writeFile(path.join(ownPrivate.root, 'bun.lock'), '{}\n');
    await git(ownPrivate.root, 'add', '-A', '--', '.', ':(exclude).devkit/gates.json*');
    await commit(ownPrivate.root, 'own-private without quality');
    const ownPrivateHead = await git(ownPrivate.root, 'rev-parse', 'HEAD');
    await verifySelf({ root: ownPrivate.root, publicKeyPem: ownPrivate.publicKeyPem });
    const ownPrivateDoctor = await doctorConsumer({
      root: ownPrivate.root,
      publicKeyPem: ownPrivate.publicKeyPem,
    });
    expect(
      ownPrivateDoctor.checks.find((check) => check.id === 'quality-gate'),
    ).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('not witnessed'),
    });
    expect(ownPrivateDoctor.ready).toBe(false);
    await expect(
      assertNamingGateProven(ownPrivate.root, [ownPrivateHead]),
    ).rejects.toThrow('release-gate-unproven: devkit-unknown');

    /* Negative control 2: a passport declaring rules still fails quality-gate and naming proof when Quality did not run. */
    const withRules = await gateConsumer({
      commands: ['echo rules gate without quality'],
      scripts: { verify: 'devkit-verify --gate .' },
      rootPassport: ROOT_PASSPORT,
    });
    await writeFile(path.join(withRules.root, 'bun.lock'), '{}\n');
    await git(withRules.root, 'add', '-A', '--', '.', ':(exclude).devkit/gates.json*');
    await commit(withRules.root, 'rules passport without quality');
    const withRulesHead = await git(withRules.root, 'rev-parse', 'HEAD');
    await verifySelf({ root: withRules.root, publicKeyPem: withRules.publicKeyPem });
    const withRulesDoctor = await doctorConsumer({
      root: withRules.root,
      publicKeyPem: withRules.publicKeyPem,
    });
    expect(
      withRulesDoctor.checks.find((check) => check.id === 'quality-gate'),
    ).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('not witnessed'),
    });
    expect(withRulesDoctor.ready).toBe(false);
    await expect(assertNamingGateProven(withRules.root, [withRulesHead])).rejects.toThrow(
      'release-gate-unproven: devkit-unknown',
    );
  }, 60_000);
});
