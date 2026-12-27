import { expect, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ACTION_REQUIRED_EXIT,
  acquireRunScratch,
  ConsumerUpdateControllerSchema,
  ReleaseOriginEvidenceSchema,
  SuiteVerificationResultSchema,
} from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ConsumerUpdateRunRequest } from '../../src/consumer-update/owner-contract.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import { ConsumerUpdateRunResultSchema } from '../src/consumer-update/run-contract.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import {
  consumerOwnerOutcomeFixture,
  declareConsumerGates,
} from './consumer-owner-fixture.ts';

const installedRuntimeFixture = async () =>
  ConsumerUpdateControllerSchema.parse({
    schema: 'consumer-update-controller/v1',
    executable: process.execPath,
    digest: 'a'.repeat(64),
    version: '1.2.3',
    workerExecutable: process.execPath,
    workerExecutableDigest: 'a'.repeat(64),
  });

const tempRoot = temporaryRoots();
async function temporary() {
  const root = await tempRoot('consumer-owner-cli-');
  await declareConsumerGates(root);
  return root;
}

test('devkit consumer-update parses root and issuer, invokes the native owner, and rejects broad options', async () => {
  const root = await temporary();
  const calls: ConsumerUpdateRunRequest[] = [];
  const output: string[] = [];
  const update: typeof runConsumerUpdate = async ({ request }) => {
    calls.push(request);
    return ConsumerUpdateRunResultSchema.parse({
      schema: 'consumer-update-run/v1',
      status: 'dry-run',
      consumerRoot: root,
      issuer: request.issuer ?? null,
      launchId: null,
      workerPid: null,
      suite: null,
      outcome: null,
      exitCode: 0,
      detail: 'parser fixture received',
      elapsedMs: 0,
    });
  };
  expect(
    await runDevkitCli({
      args: ['consumer-update', root, '--issuer', 'issuer-one', '--json'],
      consumerUpdate: update,
      stdout: (value) => output.push(value),
      stderr: () => {},
    }),
  ).toBe(0);
  expect(calls).toEqual([{ root, issuer: 'issuer-one' }]);
  expect(ConsumerUpdateRunResultSchema.parse(JSON.parse(output.join(''))).issuer).toBe(
    'issuer-one',
  );
  /* The issuer is a fact of the machine: a project's command does not name it. */
  expect(
    await runDevkitCli({
      args: ['consumer-update', root, '--json'],
      consumerUpdate: update,
      stdout: (value) => output.push(value),
      stderr: () => {},
    }),
  ).toBe(0);
  expect(calls.at(-1)).toEqual({ root });
  for (const [args, code, reason] of [
    {
      args: ['consumer-update', root, '--issuer', 'a'.repeat(33), '--json'],
      code: 1,
      reason: 'issuer',
    },
    {
      args: ['consumer-update', root, '--issuer', 'Issuer.Node', '--json'],
      code: 1,
      reason: 'issuer',
    },
    {
      args: [
        'consumer-update',
        root,
        '--issuer',
        'issuer-one',
        '--wire-socket',
        '/tmp/foreign.sock',
      ],
      code: 2,
      reason: 'Unknown option "--wire-socket"',
    },
    {
      args: [
        'consumer-update',
        root,
        '--issuer',
        'issuer-one',
        '--private-key',
        '/tmp/key',
      ],
      code: 2,
      reason: 'Unknown option "--private-key"',
    },
  ].map(
    (entry) =>
      [entry.args, entry.code, entry.reason] satisfies [string[], number, string],
  )) {
    const diagnostics: string[] = [];
    expect(
      await runDevkitCli({
        args,
        consumerUpdate: update,
        stdout: (value) => diagnostics.push(value),
        stderr: (value) => diagnostics.push(value),
      }),
    ).toBe(code);
    expect(diagnostics.join('')).toContain(reason);
  }
  expect(calls).toHaveLength(2);
});

test('devkit consumer-update refuses bare --install with an actionable hint while keeping --install <file> and --help working', async () => {
  const root = await temporary();
  const calls: ConsumerUpdateRunRequest[] = [];
  const update: typeof runConsumerUpdate = async ({ request }) => {
    calls.push(request);
    return ConsumerUpdateRunResultSchema.parse({
      schema: 'consumer-update-run/v1',
      status: 'dry-run',
      consumerRoot: root,
      issuer: request.issuer ?? null,
      launchId: null,
      workerPid: null,
      suite: null,
      outcome: null,
      exitCode: 0,
      detail: 'parser fixture received',
      elapsedMs: 0,
    });
  };
  for (const args of [
    ['consumer-update', root, '--install'],
    ['consumer-update', root, '--install='],
    ['consumer-update', root, '--install', '--check'],
    ['consumer-update', '--install', '--json', root],
    ['consumer-update', '--install', '--dry-run', root],
    ['--json', 'consumer-update', root, '--install'],
  ]) {
    const stderr: string[] = [];
    const code = await runDevkitCli({
      args,
      consumerUpdate: update,
      stdout: () => {},
      stderr: (value) => stderr.push(value),
    });
    expect(code).toBe(2);
    const message = stderr.join('');
    expect(message).toContain('--install <declaration.json>');
    expect(message).toContain('devkit consumer-update');
    expect(message).not.toContain('devkit: --install requires a value\n');
  }
  /* Negative control: value-taking framework flag missing its value before --install blames that flag. */
  const missingFlagStderr: string[] = [];
  expect(
    await runDevkitCli({
      args: ['consumer-update', root, '--output-dir', '--install'],
      consumerUpdate: update,
      stdout: () => {},
      stderr: (value) => missingFlagStderr.push(value),
    }),
  ).toBe(2);
  expect(missingFlagStderr.join('')).toContain('--output-dir requires a value');
  expect(missingFlagStderr.join('')).not.toContain('--install <declaration.json>');
  expect(calls).toHaveLength(0);

  /* Positive controls: --install <file>, plain update without --install, and --help keep working. */
  const declarationFile = path.join(root, 'ownership.json');
  expect(
    await runDevkitCli({
      args: ['consumer-update', root, '--install', declarationFile, '--json'],
      consumerUpdate: update,
      stdout: () => {},
      stderr: () => {},
    }),
  ).toBe(0);
  expect(calls.at(-1)).toEqual({ root, install: declarationFile });

  const helpOut: string[] = [];
  expect(
    await runDevkitCli({
      args: ['consumer-update', '--help'],
      consumerUpdate: update,
      stdout: (value) => helpOut.push(value),
      stderr: () => {},
    }),
  ).toBe(0);
  expect(helpOut.join('')).toContain('bun install');
});

test('--dry-run invokes the local verified target helper rather than stopping at a grammar preview', async () => {
  const root = await temporary();
  let checked = false;
  expect(
    await runDevkitCli({
      args: ['consumer-update', root, '--issuer', 'issuer-one', '--dry-run', '--json'],
      stdout: () => {},
      stderr: () => {},
      consumerUpdate: async ({ request }) => {
        checked = request.check === true;
        return ConsumerUpdateRunResultSchema.parse({
          schema: 'consumer-update-run/v1',
          status: 'dry-run',
          consumerRoot: root,
          issuer: request.issuer ?? null,
          launchId: null,
          workerPid: null,
          suite: null,
          outcome: null,
          exitCode: 0,
          detail: 'local helper was invoked',
          elapsedMs: 0,
        });
      },
    }),
  ).toBe(0);
  expect(checked).toBeTrue();
});

test('dry-run starts a real child, binds its suite result, and releases scratch after exit without a Wire call', async () => {
  const root = await temporary();
  const scratch = await acquireRunScratch({ prefix: 'consumer-owner-preview' });
  const suiteScratch = await acquireRunScratch({ prefix: 'consumer-owner-suite' });
  const updaterPath = path.join(scratch.root, 'worker.ts');
  /* The worker says what it was handed: a first installation previews the default ownership. */
  const handed = path.join(root, 'worker-handed.json');
  await writeFile(
    updaterPath,
    [
      'const args = process.argv.slice(2);',
      "const at = args.indexOf('--install');",
      `await Bun.write(${JSON.stringify(handed)}, JSON.stringify({ install: at === -1 ? null : JSON.parse(await Bun.file(args[at + 1]).text()) }));`,
      `console.log(${JSON.stringify(JSON.stringify({ result: consumerOwnerOutcomeFixture() }))});`,
      '',
    ].join('\n'),
  );
  const result = await runConsumerUpdate({
    request: { root, issuer: 'issuer-one', check: true },
    readController: installedRuntimeFixture,
    readProfile: async () => {
      throw new Error('dry-run unexpectedly called Wire profile');
    },
    prepare: async () => ({
      tag: 'v1.2.3',
      manifestPath: path.join(root, 'suite.json'),
      staging: root,
      suite: SuiteVerificationResultSchema.parse({
        schemaVersion: 1,
        version: '1.2.3',
        sourceSha: 'b'.repeat(40),
        suiteDigest: 'c'.repeat(64),
        packages: [],
      }),
      origin: ReleaseOriginEvidenceSchema.parse({
        kind: 'github-release',
        repository: 'fixture/fixture',
        fallbackFromInternal: false,
      }),
      updaterPath,
      scratch,
      suiteScratch,
      consumerRoot: root,
      installedVersion: null,
      updaterRoot: scratch.root,
      updaterDigest: 'a'.repeat(64),
      originKeyId: 'a'.repeat(64),
    }),
  });
  expect(result.status).toBe('dry-run');
  expect(result.workerPid).toBeGreaterThan(0);
  expect(result.outcome?.mode).toBe('dry-run');
  expect(JSON.parse(await readFile(handed, 'utf8'))).toEqual({
    install: {
      schemaVersion: 1,
      packages: [
        {
          name: 'stitchdevkit',
          packageFile: 'package.json',
          section: 'devDependencies',
        },
      ],
    },
  });
  expect(await Bun.file(updaterPath).exists()).toBeFalse();
  /* The fetched suite goes with the run, not only the extraction. */
  expect(await readdir(path.dirname(suiteScratch.root))).not.toContain(
    path.basename(suiteScratch.root),
  );
});

test('an exit-zero child with a foreign suite is refused', async () => {
  const root = await temporary();
  const scratch = await acquireRunScratch({ prefix: 'consumer-owner-preview-negative' });
  const updaterPath = path.join(scratch.root, 'worker.ts');
  const outcome = consumerOwnerOutcomeFixture();
  if (outcome.mode === 'adoption-required')
    throw new Error('fixture must carry next identity');
  await writeFile(
    updaterPath,
    `console.log(${JSON.stringify(JSON.stringify({ result: { ...outcome, next: { ...outcome.next, suiteDigest: 'd'.repeat(64) } } }))});\n`,
  );
  const result = await runConsumerUpdate({
    request: { root, issuer: 'issuer-one', check: true },
    readController: installedRuntimeFixture,
    prepare: async () => ({
      tag: 'v1.2.3',
      manifestPath: path.join(root, 'suite.json'),
      staging: root,
      suite: SuiteVerificationResultSchema.parse({
        schemaVersion: 1,
        version: '1.2.3',
        sourceSha: 'b'.repeat(40),
        suiteDigest: 'c'.repeat(64),
        packages: [],
      }),
      origin: ReleaseOriginEvidenceSchema.parse({
        kind: 'github-release',
        repository: 'fixture/fixture',
        fallbackFromInternal: false,
      }),
      updaterPath,
      scratch,
      suiteScratch: scratch,
      consumerRoot: root,
      installedVersion: null,
      updaterRoot: scratch.root,
      updaterDigest: 'a'.repeat(64),
      originKeyId: 'a'.repeat(64),
    }),
  });
  expect(result.status).toBe('failed');
  expect(result.detail).toBe('consumer-update-worker-result-suite-mismatch');
  expect(result.outcome).toBeNull();
});

/*
 * A preview that finds pins an apply would leave has done its job: it names them. The worker says
 * so with the code an apply uses for the same state, and the verdict is `dry-run`, not "incomplete".
 */
async function previewWith(input: {
  exitCode: number;
  pins: boolean;
  divergent?: boolean;
}) {
  const root = await temporary();
  const scratch = await acquireRunScratch({ prefix: 'consumer-owner-preview-pins' });
  const updaterPath = path.join(scratch.root, 'worker.ts');
  const outcome = consumerOwnerOutcomeFixture();
  if (outcome.mode === 'adoption-required')
    throw new Error('fixture must carry next identity');
  const withPins = {
    ...outcome,
    alignment: {
      schemaVersion: 1,
      applied: false,
      findings: input.divergent
        ? [
            {
              file: 'package.json',
              kind: 'direct-dependency',
              name: 'dotenv',
              at: 'dependencies.dotenv',
              current: '16.0.0',
              required: '17.0.0',
            },
          ]
        : [],
    },
    historicalReferences: [],
    staleReferences: input.pins
      ? [
          {
            file: 'scripts/release/project-parity.test.ts',
            line: 34,
            name: 'fd6868ae',
            kind: 'digest',
            replacement: '30504fbc',
          },
        ]
      : [],
  };
  await writeFile(
    updaterPath,
    `console.log(${JSON.stringify(JSON.stringify({ result: withPins }))});\nprocess.exit(${input.exitCode});\n`,
  );
  return runConsumerUpdate({
    request: { root, issuer: 'issuer-one', check: true },
    readController: installedRuntimeFixture,
    prepare: async () => ({
      tag: 'v1.2.3',
      manifestPath: path.join(root, 'suite.json'),
      staging: root,
      suite: SuiteVerificationResultSchema.parse({
        schemaVersion: 1,
        version: '1.2.3',
        sourceSha: 'b'.repeat(40),
        suiteDigest: 'c'.repeat(64),
        packages: [],
      }),
      origin: ReleaseOriginEvidenceSchema.parse({
        kind: 'github-release',
        repository: 'fixture/fixture',
        fallbackFromInternal: false,
      }),
      updaterPath,
      scratch,
      suiteScratch: scratch,
      consumerRoot: root,
      installedVersion: null,
      updaterRoot: scratch.root,
      updaterDigest: 'a'.repeat(64),
      originKeyId: 'a'.repeat(64),
    }),
  });
}

test('a preview that finds pins an apply would leave is a dry-run that names them', async () => {
  const result = await previewWith({ exitCode: ACTION_REQUIRED_EXIT, pins: true });
  expect(result.status).toBe('dry-run');
  expect(result.detail).toContain(
    'applying it leaves 1 pin(s) naming the replaced suite',
  );
  expect(result.detail).toContain(
    'scripts/release/project-parity.test.ts:34 fd6868ae → 30504fbc',
  );
});

test('a preview whose worker failed is still failed, with or without pins', async () => {
  for (const pins of [true, false]) {
    const result = await previewWith({ exitCode: 1, pins });
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('incomplete consumer checks');
  }
});

test('a preview that completes says what a plain update leaves in the manifests and which flag writes it', async () => {
  const result = await previewWith({ exitCode: 0, pins: false, divergent: true });
  expect(result.status).toBe('dry-run');
  expect(result.detail).toContain(
    "1 manifest value(s) differ from the suite's pins and stay as declared (dotenv): add --align to the same command",
  );
  /* The control: nothing differs, the verdict is the one it always was. */
  expect((await previewWith({ exitCode: 0, pins: false })).detail).toBe(
    'verified target preview completed without issuer admission',
  );
});
