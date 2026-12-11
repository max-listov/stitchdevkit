import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { loadSelf } from '../src/accountability/inspect.ts';
import {
  assertConsumerSdkDependencies,
  inspectConsumerSdkDependencies,
} from '../src/consumer-sdk-dependencies.ts';
import {
  CONSUMER_UPDATER_USAGE,
  ConsumerUpdaterCliInputSchema,
  parseConsumerUpdaterCli,
} from '../src/consumer-update/cli-contract.ts';
import { ConsumerUpdateResultSchema } from '../src/consumer-update/schemas.ts';
import {
  ConsumerUpdateWorkerOutputSchema,
  ConsumerUpdateWorkerOutputSchema as PublicWorkerOutputSchema,
} from '../src/consumer-update/worker-outcome.ts';
import { createTestOrigin, signedTestRecord } from './fixtures/signed-origin.ts';

const roots = temporaryRoots();

test('updater uses one public typed CLI grammar for positional, equals and boolean options', () => {
  expect(
    parseConsumerUpdaterCli([
      '--tag=v1.2.3',
      '--dry-run',
      '--json',
      'consumer',
      '--allow-downgrade=false',
    ]),
  ).toMatchObject({
    consumerRoot: 'consumer',
    tag: 'v1.2.3',
    dryRun: true,
    json: true,
    allowDowngrade: false,
  });
  expect(parseConsumerUpdaterCli([]).consumerRoot).toBe('.');
  /* A project's own declarations are rewritten only when the operator asks for it. */
  expect(parseConsumerUpdaterCli([]).align).toBeFalse();
  expect(parseConsumerUpdaterCli(['--align']).align).toBeTrue();
  expect(
    parseConsumerUpdaterCli(['consumer', '--install', 'ownership.json']).installFile,
  ).toBe(path.resolve('ownership.json'));
  expect(
    parseConsumerUpdaterCli(['consumer', '--install=ownership.json']).installFile,
  ).toBe(path.resolve('ownership.json'));
  expect(
    parseConsumerUpdaterCli(['consumer', '--owner-launch', 'token', '--json']),
  ).toMatchObject({ ownerLaunch: 'token', json: true });
});

test('bare --install without a declaration file is refused with an actionable hint instead of a bare requires-a-value error', () => {
  for (const argv of [
    ['.', '--install'],
    ['--install'],
    ['.', '--install='],
    ['.', '--install', '--dry-run'],
    ['.', '--install', '--json'],
    ['--install', '--json', '.'],
    ['--install', '--dry-run', '.'],
  ]) {
    try {
      parseConsumerUpdaterCli(argv);
      throw new Error(`bare --install was accepted: ${argv.join(' ')}`);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) return;
      expect(error.message).toBe(CONSUMER_UPDATER_USAGE);
      const cause = String(error.cause);
      expect(cause).toContain('--install <declaration.json>');
      expect(cause).toContain('without --install');
    }
  }
  /* Negative controls: value-taking updater or framework options missing their value before --install blame that option. */
  const missingValueCases: ReadonlyArray<readonly [readonly string[], string]> = [
    [['.', '--tag', '--install'], '--tag requires a value'],
    [['--output-dir', '--install'], '--output-dir requires a value'],
    [['--wait-timeout', '--install'], '--wait-timeout requires a value'],
    [['--view', '--install'], '--view'],
  ];
  for (const [argv, expectedCause] of missingValueCases) {
    try {
      parseConsumerUpdaterCli([...argv]);
      throw new Error(`missing option value was accepted: ${argv.join(' ')}`);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) return;
      expect(String(error.cause)).toContain(expectedCause);
      expect(String(error.cause)).not.toContain('--install <declaration.json>');
    }
  }
});

test('updater refuses ambiguous/missing flags and owner options before runtime work', () => {
  for (const argv of [
    ['--tag'],
    ['--tag', 'a', '--tag', 'b'],
    ['--json', '--json'],
    ['--unknown', 'x'],
    ['a', 'b'],
    ['--owner-launch', 'token'],
    ['--owner-launch', 'token', '--json', '--dry-run'],
    ['--owner-launch', 'token', '--json', '--tag', 'v1.2.3'],
    ['--origin', 'directory'],
    ['--trust-key', 'key'],
    ['--digest', 'a'],
    ['--github-fallback'],
    ['--wait'],
    ['--output-dir', 'directory'],
  ])
    expect(() => parseConsumerUpdaterCli(argv)).toThrow();
});

test('a refused argument list is reported as the usage, with the reason beneath it', () => {
  try {
    parseConsumerUpdaterCli(['--no-such-flag']);
    throw new Error('the unknown flag was accepted');
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) return;
    expect(error.message).toBe(CONSUMER_UPDATER_USAGE);
    expect(String(error.cause)).toContain('--no-such-flag');
  }
});

test('the usage names every option the schema accepts, except the owner worker token', () => {
  for (const option of Object.keys(ConsumerUpdaterCliInputSchema.shape)) {
    if (option === 'root' || option === 'owner-launch') continue;
    expect(CONSUMER_UPDATER_USAGE, option).toContain(`--${option}`);
  }
  expect(CONSUMER_UPDATER_USAGE).toContain('--dry-run');
  expect(CONSUMER_UPDATER_USAGE).toContain('--json');
  expect(CONSUMER_UPDATER_USAGE).not.toContain('--owner-launch');
});

test('worker producer and public reader share schema identity and historical omissions', () => {
  expect(PublicWorkerOutputSchema).toBe(ConsumerUpdateWorkerOutputSchema);
  const envelope: z.infer<typeof ConsumerUpdateWorkerOutputSchema> = {
    result: {
      schemaVersion: 1,
      mode: 'adoption-required',
      requirement: 'missing-gate-declaration',
      path: '.devkit/gate.json',
      nextAction: {
        kind: 'define-consumer-gate-declaration',
        documentation: 'release/templates/consumer/README.md#consumer-gate-declaration',
      },
    },
    tag: 'v1.2.3',
    staging: '/tmp/example',
  };
  expect(ConsumerUpdateWorkerOutputSchema.parse(envelope)).toEqual(envelope);
  expect(
    ConsumerUpdateWorkerOutputSchema.safeParse({
      ...envelope,
      followThrough: {
        status: 'completed',
        steps: [{ command: 'bun run check', exitCode: 0 }],
        skipped: [],
      },
    }).success,
  ).toBe(true);
  expect(
    ConsumerUpdateWorkerOutputSchema.safeParse({
      ...envelope,
      followThrough: { status: 'unknown' },
    }).success,
  ).toBe(false);
});

test('a missing archive is named with its path and the command that restores it, and the doctor keeps its diagnostic shape', async () => {
  const root = await roots('sdk-admission-cause-');
  await mkdir(path.join(root, '.devkit'));
  await writeFile(
    path.join(root, '.devkit/gate.json'),
    JSON.stringify({ schemaVersion: 1, commands: ['bun --version'] }),
  );
  const origin = await createTestOrigin();
  await writeFile(
    path.join(root, '.devkit/dependencies.json'),
    JSON.stringify({
      schemaVersion: 6,
      release: signedTestRecord(origin, {
        version: '0.1.0',
        archiveName: 'missing.tgz',
        archiveBytes: 'never written',
      }),
      archive: 'missing.tgz',
      packageFiles: ['package.json'],
    }),
  );
  const loaded = await loadSelf(root, { publicKeyPem: origin.publicKeyPem });
  await expect(assertConsumerSdkDependencies(loaded)).rejects.toThrow(
    'missing.tgz is not there; run: devkit restore',
  );
  expect(await inspectConsumerSdkDependencies(loaded)).toMatchObject({
    status: 'failed',
    blocking: true,
    detail: expect.stringContaining('missing.tgz'),
  });
});

test('a finding of a kind the alignment schema does not know is refused rather than read as nothing', () => {
  /* The control: a finding of a kind the schema does not know is refused rather than read as nothing. */
  expect(
    ConsumerUpdateResultSchema.shape.alignment.safeParse({
      schemaVersion: 1,
      applied: false,
      findings: [
        {
          file: 'package.json',
          kind: 'unknown-kind',
          name: 'zod',
          at: 'dependencies.zod',
          current: '1',
          required: '2',
        },
      ],
    }).success,
  ).toBe(false);
});
