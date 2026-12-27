import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  BATCH_LAND_USAGE,
  formatHumanBatchLandReport,
  parseApplyArgs,
  parsePrepareArgs,
} from '../src/batch-land/cli-args.ts';
import {
  BatchLandError,
  BatchLandManifestSchema,
  BatchLandReportSchema,
} from '../src/batch-land/contract.ts';
import { BATCH_LAND_CLI, writeBatchTree } from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();

describe('devkit land CLI subprocess', () => {
  test('supports --help, prepare, apply --check, apply with --verify-url and --verify-command, and failure exit codes', async () => {
    const work = await temp('batch-cli-');
    const checkoutRoot = path.join(work, 'checkout');
    const stagedRoot = path.join(work, 'staged');
    const lockDir = path.join(work, 'locks');
    const manifestPath = path.join(work, 'batch.json');

    await writeBatchTree(checkoutRoot, {
      'src/schema.ts': 'export const version = 1;\n',
      'src/old.ts': 'export const old = true;\n',
    });
    await writeBatchTree(stagedRoot, {
      'src/schema.ts': 'export const version = 2;\n',
      'src/consumer.ts':
        "import { version } from './schema.ts';\nexport const read = version;\n",
    });

    const help = await runProcess([process.execPath, BATCH_LAND_CLI, '--help'], work);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('Usage: devkit land');

    const prepareHelp = await runProcess(
      [process.execPath, BATCH_LAND_CLI, 'prepare', '--help'],
      work,
    );
    expect(prepareHelp.exitCode).toBe(0);
    expect(prepareHelp.stdout).toContain('Usage: devkit land');

    const applyHelp = await runProcess(
      [process.execPath, BATCH_LAND_CLI, 'apply', '-h'],
      work,
    );
    expect(applyHelp.exitCode).toBe(0);
    expect(applyHelp.stdout).toContain('Usage: devkit land');

    const badUsage = await runProcess(
      [process.execPath, BATCH_LAND_CLI, 'apply', '--checkout', checkoutRoot],
      work,
    );
    expect(badUsage.exitCode).toBe(2);

    const prepared = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'prepare',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--remove',
        'src/old.ts',
        '--out',
        manifestPath,
        '--json',
      ],
      work,
    );
    expect(prepared.exitCode).toBe(0);
    const preparedJson = JSON.parse(prepared.stdout);
    expect(preparedJson.out).toBe(manifestPath);
    expect(BatchLandManifestSchema.parse(preparedJson.manifest).remove).toHaveLength(1);

    const checked = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--manifest',
        manifestPath,
        '--lock-dir',
        lockDir,
        '--check',
        '--json',
      ],
      work,
    );
    expect(checked.exitCode).toBe(0);
    const checkedReport = BatchLandReportSchema.parse(JSON.parse(checked.stdout));
    expect(checkedReport.status).toBe('checked');
    expect(checkedReport.landed.writeOrder).toEqual(['src/schema.ts', 'src/consumer.ts']);

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/stale') {
          return new Response('still-v1', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
        }
        const text = await readFile(path.join(checkoutRoot, 'src/schema.ts'), 'utf8');
        return new Response(text, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      },
    });

    try {
      const applied = await runProcess(
        [
          process.execPath,
          BATCH_LAND_CLI,
          'apply',
          '--checkout',
          checkoutRoot,
          '--staged',
          stagedRoot,
          '--manifest',
          manifestPath,
          '--lock-dir',
          lockDir,
          '--verify-url',
          `http://127.0.0.1:${server.port}/live`,
          '--verify-command',
          JSON.stringify([
            process.execPath,
            '-e',
            "console.log(await Bun.file('src/schema.ts').text())",
          ]),
          '--expect',
          'version = 2',
          '--forbid',
          'SyntaxError',
          '--json',
        ],
        work,
      );
      expect(applied.exitCode).toBe(0);
      const appliedReport = BatchLandReportSchema.parse(JSON.parse(applied.stdout));
      expect(appliedReport.status).toBe('ok');
      expect(appliedReport.observerStatus).toBe('confirmed');
      expect(appliedReport.observations).toHaveLength(2);

      // Prepare a second edit and test CLI exit 1 when observer stays stale.
      await writeFile(
        path.join(stagedRoot, 'src/schema.ts'),
        'export const version = 3;\n',
      );
      const manifest2Path = path.join(work, 'batch2.json');
      const prep2 = await runProcess(
        [
          process.execPath,
          BATCH_LAND_CLI,
          'prepare',
          '--checkout',
          checkoutRoot,
          '--staged',
          stagedRoot,
          '--out',
          manifest2Path,
        ],
        work,
      );
      expect(prep2.exitCode).toBe(0);

      const staleApply = await runProcess(
        [
          process.execPath,
          BATCH_LAND_CLI,
          'apply',
          '--checkout',
          checkoutRoot,
          '--staged',
          stagedRoot,
          '--manifest',
          manifest2Path,
          '--lock-dir',
          lockDir,
          '--verify-url',
          `http://127.0.0.1:${server.port}/stale`,
          '--expect',
          'version = 3',
          '--retouch-delay-ms',
          '0',
          '--max-retouch-attempts',
          '1',
          '--json',
        ],
        work,
      );
      expect(staleApply.exitCode).toBe(1);
      const staleReport = BatchLandReportSchema.parse(JSON.parse(staleApply.stdout));
      expect(staleReport.status).toBe('observer-failed');
      expect(staleReport.observerStatus).toBe('failed');
    } finally {
      server.stop(true);
    }

    const missingManifest = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--manifest',
        absentPath(work, 'no-such-manifest.json'),
        '--lock-dir',
        lockDir,
        '--json',
      ],
      work,
    );
    expect(missingManifest.exitCode).toBe(1);
    const missingReport = BatchLandReportSchema.parse(JSON.parse(missingManifest.stdout));
    expect(missingReport.status).toBe('refused');

    const badSubcmd = await runProcess(
      [process.execPath, BATCH_LAND_CLI, 'unknown'],
      work,
    );
    expect(badSubcmd.exitCode).toBe(2);

    const expectWithoutObserver = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--manifest',
        manifestPath,
        '--lock-dir',
        lockDir,
        '--expect',
        'x',
      ],
      work,
    );
    expect(expectWithoutObserver.exitCode).toBe(2);

    const badCmdJson = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--manifest',
        manifestPath,
        '--lock-dir',
        lockDir,
        '--verify-command',
        'not-json',
      ],
      work,
    );
    expect(badCmdJson.exitCode).toBe(2);

    const invalidManifestFile = path.join(work, 'bad-manifest.json');
    await writeFile(invalidManifestFile, '{"schema":"wrong"}\n');
    const invalidManifestRun = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--manifest',
        invalidManifestFile,
        '--lock-dir',
        lockDir,
      ],
      work,
    );
    expect(invalidManifestRun.exitCode).toBe(1);
    expect(invalidManifestRun.stdout).toContain('refusal [invalid-manifest]');

    /* Flag values equal to -h or --help are parsed as values, never triggering CLI usage exit. */
    await writeFile(
      path.join(stagedRoot, 'src/schema.ts'),
      'export const version = 4;\n',
    );
    const manifest3Path = path.join(work, 'batch3.json');
    const prep3 = await runProcess(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'prepare',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedRoot,
        '--out',
        manifest3Path,
      ],
      work,
    );
    expect(prep3.exitCode).toBe(0);
    const dashServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () =>
        new Response('flag-value -h confirmed', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
    });
    try {
      const valueHelpApply = await runProcess(
        [
          process.execPath,
          BATCH_LAND_CLI,
          'apply',
          '--checkout',
          checkoutRoot,
          '--staged',
          stagedRoot,
          '--manifest',
          manifest3Path,
          '--lock-dir',
          lockDir,
          '--label',
          '-h',
          '--verify-url',
          `http://127.0.0.1:${dashServer.port}/check`,
          '--expect',
          '-h',
          '--forbid',
          '--help',
          '--json',
        ],
        work,
      );
      expect(valueHelpApply.exitCode).toBe(0);
      expect(valueHelpApply.stdout).not.toContain('Usage: devkit land');
      const valueReport = BatchLandReportSchema.parse(JSON.parse(valueHelpApply.stdout));
      expect(valueReport.status).toBe('ok');
      expect(valueReport.observerStatus).toBe('confirmed');
    } finally {
      dashServer.stop(true);
    }
  });
});

describe('devkit land CLI argument parsing and human formatting', () => {
  test('parses prepare/apply flags, rejects malformed inputs, and formats lock/check/rollback/observer reports', () => {
    expect(BATCH_LAND_USAGE).toContain('Usage: devkit land');
    expect(parsePrepareArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parsePrepareArgs(['--checkout', './c', '-h'])).toEqual({ kind: 'help' });
    expect(parseApplyArgs(['-h'])).toEqual({ kind: 'help' });
    expect(parseApplyArgs(['--checkout', './c', '--help'])).toEqual({ kind: 'help' });

    const prep = parsePrepareArgs([
      '--checkout',
      './c',
      '--staged',
      './s',
      '--path',
      'src/a.ts',
      '--remove',
      'src/old.ts',
      '--out',
      './m.json',
      '--json',
    ]);
    expect(prep).toEqual({
      kind: 'args',
      checkout: './c',
      staged: './s',
      paths: ['src/a.ts'],
      remove: ['src/old.ts'],
      out: './m.json',
      json: true,
    });
    expect(() => parsePrepareArgs(['--unknown'])).toThrow(BatchLandError);
    expect(() => parsePrepareArgs(['--checkout', './c'])).toThrow(BatchLandError);

    const helpAsValues = parseApplyArgs([
      '--checkout',
      './c',
      '--staged',
      './s',
      '--manifest',
      './m.json',
      '--label',
      '-h',
      '--verify-url',
      'http://127.0.0.1:4173/health',
      '--expect',
      '-h',
      '--forbid',
      '--help',
    ]);
    expect(helpAsValues.kind).toBe('args');
    if (helpAsValues.kind !== 'args') throw new Error('Expected parsed apply args');
    expect(helpAsValues.label).toBe('-h');
    expect(helpAsValues.observers).toEqual([
      {
        kind: 'http',
        url: 'http://127.0.0.1:4173/health',
        expect: ['-h'],
        forbid: ['--help'],
      },
    ]);

    const applied = parseApplyArgs([
      '--checkout',
      './c',
      '--staged',
      './s',
      '--manifest',
      './m.json',
      '--wait-ms',
      '500',
      '--label',
      'worker-1',
      '--lock-dir',
      './locks',
      '--warn-prefix',
      'apps/native',
      '--format-check',
      JSON.stringify({ name: 'fmt', argv: ['bun', '--version'] }),
      '--before-write-check',
      JSON.stringify({ name: 'pre', argv: ['bun', '--version'] }),
      '--post-land-check',
      JSON.stringify({ name: 'post', argv: ['bun', '--version'] }),
      '--verify-url',
      'http://127.0.0.1:4173/health',
      '--expected-status',
      '200',
      '--content-type',
      'application/json',
      '--verify-command',
      JSON.stringify(['bun', '--version']),
      '--expect',
      'ok',
      '--forbid',
      'err',
      '--timeout-ms',
      '5000',
      '--retouch-delay-ms',
      '25',
      '--max-retouch-attempts',
      '2',
      '--check',
      '--json',
    ]);
    expect(applied.kind).toBe('args');
    if (applied.kind !== 'args') throw new Error('Expected parsed apply args');
    expect(applied.waitMs).toBe(500);
    expect(applied.label).toBe('worker-1');
    expect(applied.formatCheck?.name).toBe('fmt');
    expect(applied.beforeWriteChecks).toHaveLength(1);
    expect(applied.postLandChecks).toHaveLength(1);
    expect(applied.observers).toHaveLength(2);
    expect(() => parseApplyArgs(['--checkout', './c'])).toThrow(BatchLandError);
    expect(() =>
      parseApplyArgs([
        '--checkout',
        './c',
        '--staged',
        './s',
        '--manifest',
        './m',
        '--wait-ms',
        '-1',
      ]),
    ).toThrow(BatchLandError);
    expect(() =>
      parseApplyArgs([
        '--checkout',
        './c',
        '--staged',
        './s',
        '--manifest',
        './m',
        '--format-check',
        '{}',
      ]),
    ).toThrow(BatchLandError);
    expect(() =>
      parseApplyArgs([
        '--checkout',
        './c',
        '--staged',
        './s',
        '--manifest',
        './m',
        '--expected-status',
        '200',
      ]),
    ).toThrow(BatchLandError);

    const rendered = formatHumanBatchLandReport({
      schema: 'batch-land-report/v1',
      status: 'check-failed-rolled-back',
      mode: 'apply',
      observerStatus: 'not-configured',
      retouchedAfterMiss: false,
      landed: {
        replaced: ['src/a.ts'],
        added: [],
        removed: [],
        writeOrder: ['src/a.ts'],
      },
      brokenCycles: [
        {
          from: 'src/a.ts',
          to: 'src/b.ts',
          specifier: './b.ts',
          edgeKind: 'type-only',
          cycle: ['src/a.ts', 'src/b.ts'],
        },
      ],
      warnings: [
        { code: 'sensitive-path-prefix', path: 'apps/native/a.ts', detail: 'native' },
      ],
      refusals: [{ code: 'post-land-check-failed', path: 'lint', detail: 'exit 1' }],
      touched: [],
      observations: [
        {
          kind: 'http',
          target: 'http://127.0.0.1/h',
          confirmed: false,
          attempts: 2,
          retouchedAfterMiss: false,
          detail: 'miss',
        },
      ],
      lockHolder: {
        holder: 'kernel-flock',
        pid: 42,
        host: 'node',
        label: 'w1',
        startedAt: '2026-12-04T00:00:00.000Z',
        checkoutRoot: '/tmp/c',
      },
      checks: [
        {
          name: 'lint',
          phase: 'post-land',
          status: 'failed',
          argv: ['lint'],
          matchedPaths: ['src/a.ts'],
          exitCode: 1,
          timedOut: false,
          durationMs: 5,
          detail: 'failed',
          output: '',
        },
      ],
      rollback: {
        restored: ['src/a.ts'],
        removedAdded: [],
        skippedThirdParty: [{ path: 'src/b.ts', reason: 'edited' }],
        failed: [{ path: 'src/c.ts', detail: 'err' }],
        complete: false,
      },
    });
    expect(rendered).toContain('lock-holder: "w1"');
    expect(rendered).toContain('rollback (incomplete)');
    expect(rendered).toContain('rollback-skipped src/b.ts');
    expect(rendered).toContain('rollback-failed src/c.ts');
    expect(rendered).toContain('broken-cycle [type-only]');
    expect(rendered).toContain('warning [sensitive-path-prefix]');
  });
});
