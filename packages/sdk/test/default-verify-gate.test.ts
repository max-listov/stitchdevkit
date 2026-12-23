import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { typecheckedBy } from '../quality/test/fixtures/typescript-project.ts';
import {
  lintScriptInvokesQualityCheck,
  resolveConsumerGateDeclaration,
} from '../src/accountability/default-gate.ts';
import { openGateRun, recordQualityWitness } from '../src/accountability/gate-witness.ts';
import { loadGateDeclaration } from '../src/accountability/inspect.ts';
import { computeGateStepDigests } from '../src/accountability/step-digests.ts';
import { verifySelf } from '../src/accountability/verify.ts';
import { inspectConsumerUpdateAdoptionRequirement } from '../src/consumer-update/transaction.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { readGateAttestation } from '../src/gate-attestation.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../src/package-supply-contract.ts';

const tempRoot = temporaryRoots();
const SDK_DIR = path.resolve(import.meta.dir, '..');
const VERIFY_CLI = path.join(SDK_DIR, 'src/consumer-verify-cli.ts');
const DEVKIT_CLI = path.join(SDK_DIR, 'release/src/devkit-cli.ts');
const BIOME_BIN = path.resolve(SDK_DIR, '../../node_modules/.bin/biome');
const VALID_INTEGRITY =
  'sha512-IYmmqSV13A2xotmJHbOkwh8/sIzK/ZzVsDxoSJL7lSr8I4JMCMLopR4rCJJzVKo8IyK8OU1lXUiQjBT35DiijQ==';
const VERSION = '0.293.1';
const PATH_WITH_BUN = `${path.dirname(process.execPath)}:${Bun.env.PATH ?? ''}`;
const VERIFY_ENV = { ...Bun.env, PATH: PATH_WITH_BUN };

const jsonLine = (value: unknown): string => `${JSON.stringify(value)}\n`;
const FULL_PASSPORT = jsonLine({
  schemaVersion: 1,
  identity: { repositoryId: 'owner/default-gate-fixture' },
  rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
});
const MINIMAL_PASSPORT = jsonLine({
  schemaVersion: 1,
  identity: {
    repositoryId: 'owner/minimal-fixture',
    project: 'minimal-fixture',
    productName: 'Minimal Fixture',
  },
  presentation: { version: 1, icon: 'heroicons:cube' },
});
const OWN_PRIVATE_PASSPORT = jsonLine({
  schemaVersion: 1,
  identity: { repositoryId: 'owner/private-fixture', policy: 'own-private' },
});

const writeJson = (file: string, value: unknown) => writeFile(file, jsonLine(value));
const writeDeclared = async (root: string, content: string) => {
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(path.join(root, '.devkit/gate.json'), content);
};

const appendStep = (logFile: string, tag: string): string =>
  `printf '%s\\n' '${tag}' >> '${logFile}'`;
const doctorAt = (root: string) =>
  doctorConsumer({ root, ownerFile: { environment: { HOME: root } } });
const verifyAt = (root: string) => verifySelf({ root, environment: VERIFY_ENV });
const expectGateCheckFailed = async (root: string, label: string, contains?: string) => {
  const doctor = await doctorAt(root);
  expect(doctor.ready, label).toBe(false);
  expect(
    doctor.checks.find((c) => c.id === 'gate-declaration'),
    label,
  ).toMatchObject({
    status: 'failed',
    blocking: true,
    ...(contains === undefined ? {} : { detail: expect.stringContaining(contains) }),
  });
};
const stepDigestsAt = async (root: string) => {
  const loaded = await loadGateDeclaration(root);
  return computeGateStepDigests({
    root,
    steps: loaded.gate.steps ?? [],
    excludedPaths: ['.devkit/gates.json'],
    excludedPatterns: [],
    declarationSource: loaded.declarationSource,
  });
};

const DEFAULT_SCRIPTS: Record<string, string> = {
  check: 'true',
  test: 'true',
  'devkit:verify': 'devkit-verify --gate .',
};
const BASE_LOCK = {
  lockfileVersion: 2,
  configVersion: 1,
  workspaces: {
    '': {
      name: 'sample-default-gate-consumer',
      dependencies: { zod: '^4.6.7' },
      devDependencies: { stitchdevkit: VERSION },
    },
  },
  packages: {
    stitchdevkit: [
      `stitchdevkit@${VERSION}`,
      '',
      { peerDependencies: { zod: '^4.6.7' } },
      VALID_INTEGRITY,
    ],
    zod: ['zod@4.6.7', '', {}, VALID_INTEGRITY],
  },
};

async function writePkg(dir: string, meta: Record<string, unknown>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'package.json'), jsonLine(meta));
  await writeFile(path.join(dir, 'index.js'), 'export const ok = true;\n');
}

async function createConsumer(
  options: {
    readonly scripts?: Record<string, string>;
    readonly passport?: string | null;
    readonly gateJson?: string | null;
    readonly includeQualityBins?: boolean;
  } = {},
): Promise<string> {
  const root = await tempRoot('devkit-default-gate-');
  const pkg = {
    name: 'sample-default-gate-consumer',
    private: true,
    type: 'module',
    scripts: options.scripts ?? DEFAULT_SCRIPTS,
    dependencies: { zod: '^4.6.7' },
    devDependencies: { stitchdevkit: VERSION },
  };
  await writeJson(path.join(root, 'package.json'), pkg);
  await writeFile(path.join(root, '.gitignore'), 'node_modules/\n.devkit/gates.json\n');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/index.ts'), 'console.log(1);\n');
  await typecheckedBy(root, ['src/**/*.ts']);
  if (options.passport)
    await writeFile(path.join(root, '.passport.json'), options.passport);
  if (options.gateJson) await writeDeclared(root, options.gateJson);
  await writeJson(path.join(root, 'bun.lock'), BASE_LOCK);
  const devkitDir = path.join(root, 'node_modules/stitchdevkit');
  await writePkg(devkitDir, {
    name: 'stitchdevkit',
    version: VERSION,
    type: 'module',
    exports: { '.': './index.js' },
    devkitSupply: CURRENT_PACKAGE_SUPPLY,
    peerDependencies: { zod: '^4.6.7' },
    entrypoints: { update: './lib/entrypoints/update.js' },
  });
  await mkdir(path.join(devkitDir, 'lib'), { recursive: true });
  await writeJson(path.join(devkitDir, 'lib/package-imports.json'), {
    schema: 'devkit-package-imports/v1',
    imports: { zod: ['zod'] },
  });
  await writePkg(path.join(root, 'node_modules/zod'), {
    name: 'zod',
    version: '4.6.7',
    type: 'module',
    exports: { '.': './index.js' },
  });
  if (options.includeQualityBins === true) {
    await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
    await symlink(BIOME_BIN, path.join(root, 'node_modules/.bin/biome'));
    await symlink(DEVKIT_CLI, path.join(root, 'node_modules/.bin/devkit'));
    await writeJson(path.join(root, 'biome.json'), {
      root: true,
      formatter: { enabled: false },
      files: { includes: ['src/**'] },
    });
  }
  const gitBase: readonly [string, ...string[]] = [
    'git',
    '-c',
    'user.email=t@example.com',
    '-c',
    'user.name=T',
  ];
  requireProcessSync([...gitBase, 'init', '-q'], root);
  requireProcessSync([...gitBase, 'add', '.'], root);
  requireProcessSync([...gitBase, 'commit', '-qm', 'i'], root);
  return root;
}

describe('default verify gate without .devkit/gate.json', () => {
  test('derives wave gate from package.json, executes with quality witness, reuses on second run, and passes doctor', async () => {
    const logFile = path.join(await tempRoot('devkit-default-gate-log-'), 'steps.log');
    const root = await createConsumer({
      scripts: {
        'db:generate': appendStep(logFile, 'db-generate'),
        check: appendStep(logFile, 'check'),
        lint: appendStep(logFile, 'lint'),
        test: appendStep(logFile, 'test'),
        build: appendStep(logFile, 'build'),
        'devkit:verify': 'devkit verify --gate .',
      },
      passport: FULL_PASSPORT,
      includeQualityBins: true,
    });

    const resolved = await resolveConsumerGateDeclaration(root);
    expect(resolved.status).toBe('ok');
    if (resolved.status !== 'ok') return;
    expect(resolved.declarationSource).toBe('default');
    expect(resolved.gate.attestationPath).toBe('.devkit/gates.json');
    expect(resolved.gate.steps).toEqual([
      { name: 'db-generate', command: 'bun run db:generate', wave: 1 },
      { name: 'check', command: 'bun run check', wave: 2 },
      { name: 'lint', command: 'bun run lint', wave: 2 },
      { name: 'quality', command: 'bun devkit quality check', wave: 2 },
      { name: 'test', command: 'bun run test', wave: 3 },
      { name: 'build', command: 'bun run build', wave: 4 },
    ]);

    const first = await verifyAt(root);
    expect(first.gates).toBe('executed');
    expect(first.gateDigest).toMatch(/^[0-9a-f]{64}$/u);

    const readLog = async () => (await readFile(logFile, 'utf8')).trim().split('\n');
    const executed = await readLog();
    expect(executed[0]).toBe('db-generate');
    expect(executed.slice(1, 3).sort()).toEqual(['check', 'lint']);
    expect(executed.slice(3)).toEqual(['test', 'build']);

    const attestation = await readGateAttestation(path.join(root, '.devkit/gates.json'));
    expect(attestation?.quality.witnessed).toBe(true);
    expect(
      attestation?.stepResults?.map((e) => [e.name, e.status, e.qualityWitnessed]),
    ).toEqual([
      ['db-generate', 'executed', false],
      ['check', 'executed', false],
      ['lint', 'executed', false],
      ['quality', 'executed', true],
      ['test', 'executed', false],
      ['build', 'executed', false],
    ]);

    expect(await verifyAt(root)).toMatchObject({
      gates: 'reused',
      gateDigest: first.gateDigest,
    });
    expect(await readLog()).toHaveLength(5);

    const cliGate = await runProcess(
      [process.execPath, VERIFY_CLI, '--gate', root],
      root,
      {
        timeoutMs: 30_000,
        environmentWith: { DEVKIT_GATE_ADMITTED: '1', PATH: PATH_WITH_BUN },
      },
    );
    expect(cliGate.exitCode, cliGate.stderr).toBe(0);
    expect(JSON.parse(cliGate.stdout)).toMatchObject({
      gates: 'reused',
      gateDigest: first.gateDigest,
    });

    const doctor = await doctorAt(root);
    expect(doctor).toMatchObject({ state: 'verified', ready: true });
    expect(doctor.checks.filter((check) => check.status === 'failed')).toEqual([]);

    const beforeDigests = await stepDigestsAt(root);
    const checkFiles = beforeDigests.filesByStep.get('check');
    expect(
      ['package.json', '.passport.json', '.devkit/gate.json'].map((f) =>
        checkFiles?.has(f),
      ),
    ).toEqual([true, true, false]);

    await writeFile(
      path.join(root, '.passport.json'),
      FULL_PASSPORT.replace('default-gate-fixture', 'default-gate-fixture-updated'),
    );
    expect((await stepDigestsAt(root)).digestsByName.get('check')).not.toBe(
      beforeDigests.digestsByName.get('check'),
    );
  }, 60_000);

  test('deduplicates quality step when scripts.lint already invokes devkit-quality check', async () => {
    for (const yes of [
      'devkit quality check',
      'bun devkit quality check',
      'biome check . && ./node_modules/.bin/devkit quality check',
      'devkit-quality check',
      'bun devkit-quality check',
    ])
      expect(lintScriptInvokesQualityCheck(yes), yes).toBe(true);
    for (const no of [
      'biome check .',
      'devkit quality plugins',
      'devkit-quality plugins',
      'devkit-quality check-extra',
      'my-devkit-quality check',
    ])
      expect(lintScriptInvokesQualityCheck(no), no).toBe(false);

    const root = await createConsumer({
      scripts: {
        check: 'true',
        lint: 'bun devkit quality check',
        test: 'true',
        'devkit:verify': 'devkit verify --gate .',
      },
      passport: FULL_PASSPORT,
      includeQualityBins: true,
    });
    const resolved = await resolveConsumerGateDeclaration(root);
    expect(resolved.status).toBe('ok');
    if (resolved.status !== 'ok') return;
    expect(resolved.gate.steps).toEqual([
      { name: 'check', command: 'bun run check', wave: 1 },
      { name: 'lint', command: 'bun run lint', wave: 1 },
      { name: 'test', command: 'bun run test', wave: 2 },
    ]);

    expect((await verifyAt(root)).gates).toBe('executed');
    const attestation = await readGateAttestation(path.join(root, '.devkit/gates.json'));
    expect(attestation?.quality.witnessed).toBe(true);
    expect(
      attestation?.stepResults?.find((entry) => entry.name === 'lint')?.qualityWitnessed,
    ).toBe(true);
    expect(await doctorAt(root)).toMatchObject({ state: 'verified', ready: true });
  }, 60_000);

  test('omits quality step for minimal or absent .passport.json, and keeps it for own-private passports', async () => {
    const passportCases: ReadonlyArray<readonly [string, string | null]> = [
      ['minimal', MINIMAL_PASSPORT],
      ['absent', null],
    ];
    for (const [label, passport] of passportCases) {
      const root = await createConsumer({ passport });
      const resolved = await resolveConsumerGateDeclaration(root);
      expect(resolved.status, label).toBe('ok');
      if (resolved.status === 'ok') {
        expect(resolved.gate.steps, label).toEqual([
          { name: 'check', command: 'bun run check', wave: 1 },
          { name: 'test', command: 'bun run test', wave: 2 },
        ]);
      }
      expect((await verifyAt(root)).gates, label).toBe('executed');
      expect((await verifyAt(root)).gates, label).toBe('reused');
      if (label === 'minimal') {
        expect(await doctorAt(root)).toMatchObject({ state: 'verified', ready: true });
      }
    }

    const ownPrivate = await resolveConsumerGateDeclaration(
      await createConsumer({ passport: OWN_PRIVATE_PASSPORT }),
    );
    expect(ownPrivate.status).toBe('ok');
    if (ownPrivate.status === 'ok') {
      expect(ownPrivate.gate.steps?.map((step) => step.name)).toEqual([
        'check',
        'quality',
        'test',
      ]);
    }
  }, 60_000);

  test('explicit .devkit/gate.json takes precedence over package.json defaults', async () => {
    const logFile = path.join(await tempRoot('devkit-explicit-gate-log-'), 'steps.log');
    const root = await createConsumer({
      scripts: {
        check: appendStep(logFile, 'default-check'),
        lint: appendStep(logFile, 'default-lint'),
        test: appendStep(logFile, 'default-test'),
        build: appendStep(logFile, 'default-build'),
        'devkit:verify': 'devkit-verify --gate .',
      },
      gateJson: jsonLine({
        schemaVersion: 1,
        commands: [appendStep(logFile, 'explicit-custom')],
      }),
    });

    const resolved = await resolveConsumerGateDeclaration(root);
    expect(resolved.status).toBe('ok');
    if (resolved.status === 'ok') expect(resolved.declarationSource).toBe('declared');
    expect((await verifyAt(root)).gates).toBe('executed');
    expect((await readFile(logFile, 'utf8')).trim().split('\n')).toEqual([
      'explicit-custom',
    ]);
  });

  test('corrupt, invalid, empty, directory, ENOTDIR, and symlink .devkit/gate.json fail closed without falling back', async () => {
    const validTarget = path.join(
      await tempRoot('devkit-symlink-target-'),
      'valid-gate.json',
    );
    await writeFile(validTarget, jsonLine({ schemaVersion: 1, commands: ['true'] }));

    type BrokenCase = readonly [
      string,
      'invalid-declared' | 'unreadable-declared',
      boolean,
      (root: string) => Promise<void>,
    ];
    const writeBroken: readonly BrokenCase[] = [
      ['corrupt JSON', 'invalid-declared', true, (r) => writeDeclared(r, '{broken')],
      ['invalid schema', 'invalid-declared', true, (r) => writeDeclared(r, '{}\n')],
      ['empty file', 'unreadable-declared', true, (r) => writeDeclared(r, '')],
      [
        'directory',
        'unreadable-declared',
        true,
        async (r) =>
          void (await mkdir(path.join(r, '.devkit/gate.json'), { recursive: true })),
      ],
      [
        'symlink',
        'unreadable-declared',
        true,
        async (r) => {
          await mkdir(path.join(r, '.devkit'), { recursive: true });
          await symlink(validTarget, path.join(r, '.devkit/gate.json'));
        },
      ],
      [
        'ENOTDIR',
        'unreadable-declared',
        false,
        (r) => writeFile(path.join(r, '.devkit'), 'not-a-directory'),
      ],
    ];

    for (const [label, expected, hasDir, setup] of writeBroken) {
      const root = await createConsumer();
      await setup(root);
      expect((await resolveConsumerGateDeclaration(root)).status, label).toBe(expected);
      await expect(verifySelf({ root }), label).rejects.toThrow('.devkit/gate.json');
      if (!hasDir) continue;
      const run = await openGateRun({
        root,
        attestationPath: path.join(root, '.devkit/gates.json'),
      });
      try {
        const witnessInput = { cwd: root, version: VERSION, passportText: FULL_PASSPORT };
        expect(await recordQualityWitness(witnessInput), label).toBe('no-active-run');
      } finally {
        await run.close();
      }
      await expectGateCheckFailed(root, label);
    }
  });

  test('missing check or test script fails with clear diagnostic naming missing script(s) in verifySelf and doctor', async () => {
    const missingCases: ReadonlyArray<
      readonly [Record<string, string>, readonly string[], string]
    > = [
      [{ check: 'true', 'devkit:verify': 'devkit-verify --gate .' }, ['test'], 'test'],
      [{ test: 'true', 'devkit:verify': 'devkit-verify --gate .' }, ['check'], 'check'],
      [{ 'devkit:verify': 'devkit-verify --gate .' }, ['check', 'test'], 'check, test'],
    ];
    for (const [scripts, missing, text] of missingCases) {
      const root = await createConsumer({ scripts });
      expect(await resolveConsumerGateDeclaration(root)).toMatchObject({
        status: 'missing-default-requirements',
        missingScripts: missing,
      });
      await expect(verifySelf({ root })).rejects.toThrow(text);
      await expectGateCheckFailed(root, text, text);
    }
    expect(
      await resolveConsumerGateDeclaration(await tempRoot('devkit-default-no-pkg-')),
    ).toMatchObject({
      status: 'missing-default-requirements',
      reason: expect.stringContaining('package.json'),
    });
  });

  test('consumer-update allows valid default gate, refuses empty package.json as missing, and refuses corrupt/symlink gate.json as invalid', async () => {
    const valid = await tempRoot('devkit-cu-default-');
    const pkg = { name: 'app', scripts: { check: 'tsc', test: 'bun test' } };
    await writeFile(path.join(valid, 'package.json'), jsonLine(pkg));
    expect(await inspectConsumerUpdateAdoptionRequirement(valid)).toBeNull();

    const empty = await tempRoot('devkit-cu-empty-');
    await writeFile(path.join(empty, 'package.json'), '{}\n');
    expect(await inspectConsumerUpdateAdoptionRequirement(empty)).toMatchObject({
      mode: 'adoption-required',
      requirement: 'missing-gate-declaration',
    });

    await writeDeclared(valid, '{corrupt');
    const invalid = {
      mode: 'adoption-required',
      requirement: 'invalid-gate-declaration',
    };
    expect(await inspectConsumerUpdateAdoptionRequirement(valid)).toMatchObject(invalid);

    const target = path.join(await tempRoot('devkit-cu-link-target-'), 'gate.json');
    await writeFile(target, jsonLine({ schemaVersion: 1, commands: ['true'] }));
    await rm(path.join(valid, '.devkit/gate.json'));
    await symlink(target, path.join(valid, '.devkit/gate.json'));
    expect(await inspectConsumerUpdateAdoptionRequirement(valid)).toMatchObject(invalid);
  });
});
