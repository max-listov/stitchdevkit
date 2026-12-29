import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { startCliStep } from 'stitchkit/cli';
import { z } from 'zod';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { taskBacklog } from '../../quality/test/fixtures/task-backlog.ts';
import { currentProcessEnvironment } from '../../src/command.ts';
import { DEVKIT_STEP_SPECS } from '../src/cli/cli-step-specs.ts';
import { resolveDevkitOperation, shouldSkipDevkitStep } from '../src/cli/cli-steps.ts';
import { DEVKIT_PROGRAM } from '../src/cli/program-identity.ts';

const tempRoot = temporaryRoots();
const REPO_ROOT = path.resolve(import.meta.dir, '../../../..');
const DEVKIT_CLI = path.resolve(import.meta.dir, '../src/devkit-cli.ts');

const StepRecordSchema = z.looseObject({
  id: z.string(),
  at: z.string(),
  state: z.string(),
  program: z.string().optional(),
  title: z.string().optional(),
  operation: z.string().optional(),
  name: z.unknown().optional(),
  reads: z.boolean().optional(),
  place: z.string().optional(),
  main: z.unknown().optional(),
  code: z.string().nullable().optional(),
  durationMs: z.number().optional(),
  pid: z.number().optional(),
  parent: z.number().optional(),
  result: z
    .looseObject({
      kind: z.string(),
      items: z.array(z.record(z.string(), z.unknown())).optional(),
      total: z.number().optional(),
    })
    .optional(),
});
type StepRecord = z.infer<typeof StepRecordSchema>;

const QueueJsonSchema = z.looseObject({
  status: z.string(),
  holders: z.array(z.unknown()).optional(),
  waiters: z.array(z.unknown()).optional(),
  concurrentRuns: z.number().optional(),
  raises: z.array(z.unknown()).optional(),
});

const HistoryJsonSchema = z.looseObject({
  histories: z.array(z.looseObject({ totalRuns: z.number() })),
});

const ProcessListJsonSchema = z.array(z.looseObject({ name: z.string() }));

async function readStepLines(file: string): Promise<StepRecord[]> {
  const exists = await Bun.file(file).exists();
  if (!exists) return [];
  const raw = await readFile(file, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => StepRecordSchema.parse(JSON.parse(line)));
}

function buildEnvironment(
  stepsFile: string | null,
  extra: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(currentProcessEnvironment())) {
    /* A command of a test writes no steps, so one whose steps are the subject is not told it is one. */
    if (value !== undefined && key !== 'STITCHKIT_STEPS' && key !== 'NODE_ENV')
      result[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  if (stepsFile !== null) result.STITCHKIT_STEPS = stepsFile;
  return result;
}

function runDevkit(
  args: readonly string[],
  cwd: string,
  stepsFile: string | null,
  extraEnv: Readonly<Record<string, string | undefined>> = {},
) {
  return runProcess(['bun', '--no-env-file', DEVKIT_CLI, ...args], cwd, {
    exact: true,
    environment: buildEnvironment(stepsFile, extraEnv),
  });
}

function collectShownValues(value: unknown, trail: string[] = []): string[] {
  const issues: string[] = [];
  if (typeof value === 'string') {
    if (/[\u0400-\u04FF]/u.test(value)) {
      issues.push(`${trail.join('.')}: contains Cyrillic (${value})`);
    }
    return issues;
  }
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      issues.push(...collectShownValues(entry, [...trail, String(index)]));
    }
    return issues;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value);
    const keys = entries.map(([key]) => key);
    if (
      keys.length > 0 &&
      keys.every((key) => key === 'en' || key === 'ru') &&
      (keys.includes('en') || keys.includes('ru'))
    ) {
      issues.push(`${trail.join('.')}: uses a language map instead of a plain string`);
    }
    for (const [key, entry] of entries) {
      issues.push(...collectShownValues(entry, [...trail, key]));
    }
  }
  return issues;
}

describe('devkit STITCHKIT_STEPS reporting', () => {
  test('every declared shown spec validates against its Zod schemas and uses plain English strings only', () => {
    for (const [key, spec] of Object.entries(DEVKIT_STEP_SPECS)) {
      expect(collectShownValues(spec.shown, [key])).toEqual([]);
      const rawEffect = 'effect' in spec ? spec.effect : undefined;
      const effect = typeof rawEffect === 'function' ? rawEffect({}) : rawEffect;
      const step = startCliStep({
        program: DEVKIT_PROGRAM,
        operation: spec.operation,
        ...(effect ? { effect } : {}),
        shown: spec.shown,
        schemas: spec.schemas,
        input: {},
      });
      step.succeed();
    }
    /* Unknown positional arguments (package, stand, or directory names) never become subcommands. */
    expect(resolveDevkitOperation('preview', ['my-consumer-dir'])).toBe('preview');
    expect(resolveDevkitOperation('doctor', ['my-repo'])).toBe('doctor');
    expect(resolveDevkitOperation('dev', ['up'])).toBe('dev up');
    expect(resolveDevkitOperation('dev', ['my-stand'])).toBe('dev');
    expect(resolveDevkitOperation('process', ['ls'])).toBe('process list');
    expect(resolveDevkitOperation('process', ['my-worker'])).toBe('process');
    expect(resolveDevkitOperation('quality', ['check'])).toBe('quality check');
    expect(resolveDevkitOperation('quality', ['unknown-arg'])).toBe('quality');
  });

  test('devkit run writes running immediately, hides inner command tokens, and reports result and duration', async () => {
    const dir = await tempRoot('devkit-steps-run-');
    const stepsFile = path.join(dir, 'steps.jsonl');
    const secret = 'tok_super_secret_987654';
    const result = await runDevkit(
      [
        'run',
        '--label',
        'demo-step',
        '--kind',
        'test',
        '--observe-only',
        '--',
        'bun',
        '-e',
        `console.log('ok'); void '${secret}';`,
      ],
      dir,
      stepsFile,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('ok\n');
    const raw = await readFile(stepsFile, 'utf8');
    expect(raw).not.toContain(secret);
    const lines = await readStepLines(stepsFile);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      state: 'running',
      program: 'devkit',
      title: 'DevKit',
      operation: 'run',
      name: 'Run command',
      place: 'demo-step',
    });
    expect(lines[1]).toMatchObject({
      id: lines[0]?.id,
      state: 'succeeded',
      code: null,
      place: 'demo-step',
      main: 'Passed',
      result: {
        kind: 'numbers',
        items: [{ name: 'Exit code', value: 0 }],
      },
    });
    expect(typeof lines[1]?.durationMs).toBe('number');
  });

  test('devkit run distinguishes refusal, command failure, and signal interruption without staying running', async () => {
    const dir = await tempRoot('devkit-steps-outcomes-');

    /* Refusal: invalid CLI arguments exit 64. */
    const refusedFile = path.join(dir, 'refused.jsonl');
    const refused = await runDevkit(['run', '--label', 'bad-args'], dir, refusedFile);
    expect(refused.exitCode).toBe(64);
    const refusedLines = await readStepLines(refusedFile);
    expect(refusedLines).toHaveLength(2);
    expect(refusedLines[1]).toMatchObject({
      id: refusedLines[0]?.id,
      state: 'refused',
      code: 'INVALID_ARGUMENTS',
      main: 'Refused',
      result: {
        kind: 'numbers',
        items: [{ name: 'Exit code', value: 64 }],
      },
    });

    /* Failure: inner command exits non-zero (including exit 2) and keeps Failed + Exit code. */
    const failedFile = path.join(dir, 'failed.jsonl');
    const failed = await runDevkit(
      [
        'run',
        '--label',
        'failing-cmd',
        '--kind',
        'test',
        '--observe-only',
        '--',
        'bun',
        '-e',
        'process.exit(2)',
      ],
      dir,
      failedFile,
    );
    expect(failed.exitCode).toBe(2);
    const failedLines = await readStepLines(failedFile);
    expect(failedLines).toHaveLength(2);
    expect(failedLines[1]).toMatchObject({
      id: failedLines[0]?.id,
      state: 'failed',
      code: 'COMMAND_FAILED',
      main: 'Failed',
      result: {
        kind: 'numbers',
        items: [{ name: 'Exit code', value: 2 }],
      },
    });

    /* Interruption: running line appears immediately, SIGTERM writes terminal failed line. */
    const interruptedFile = path.join(dir, 'interrupted.jsonl');
    const child = spawnUnderTest(
      [
        'bun',
        '--no-env-file',
        DEVKIT_CLI,
        'run',
        '--label',
        'slow-cmd',
        '--kind',
        'test',
        '--observe-only',
        '--',
        'bun',
        '-e',
        'setInterval(() => {}, 1000)',
      ],
      {
        cwd: dir,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        env: buildEnvironment(interruptedFile),
      },
    );
    await until(
      async () => {
        const lines = await readStepLines(interruptedFile);
        return lines.length === 1 && lines[0]?.state === 'running';
      },
      10_000,
      'running step line appears while devkit run is active',
    );
    child.kill('SIGTERM');
    const exitCode = await child.exited;
    expect(exitCode).not.toBe(0);
    const interruptedLines = await readStepLines(interruptedFile);
    expect(interruptedLines).toHaveLength(2);
    expect(interruptedLines[0]).toMatchObject({
      state: 'running',
      operation: 'run',
      place: 'slow-cmd',
    });
    expect(interruptedLines[1]).toMatchObject({
      id: interruptedLines[0]?.id,
      state: 'failed',
      code: 'INTERRUPTED',
      main: 'Interrupted',
      result: {
        kind: 'numbers',
        items: [{ name: 'Exit code', value: 143 }],
      },
    });
  });

  test('devkit quality stamp, queue, run history, and preview add match their full answers', async () => {
    const dir = await tempRoot('devkit-steps-commands-');

    /* quality stamp */
    const doc = path.join(dir, 'sample.md');
    await writeFile(
      doc,
      [
        '---',
        'title: Sample',
        'description: One line.',
        'status: inbox',
        '---',
        '',
        'Body.',
      ].join('\n'),
    );
    const stampSteps = path.join(dir, 'stamp.jsonl');
    const stampResult = await runDevkit(
      ['quality', 'stamp', '--created', doc],
      dir,
      stampSteps,
    );
    expect(stampResult.exitCode).toBe(0);
    const stampLines = await readStepLines(stampSteps);
    expect(stampLines).toHaveLength(2);
    expect(stampLines[0]).toMatchObject({
      state: 'running',
      program: 'devkit',
      title: 'DevKit',
      operation: 'quality stamp',
      name: 'Stamp document',
      reads: false,
      place: 'sample.md',
    });
    expect(stampLines[1]).toMatchObject({
      id: stampLines[0]?.id,
      state: 'succeeded',
      main: 1,
      result: {
        kind: 'numbers',
        items: [{ name: 'Findings', value: 0 }],
      },
    });

    /* queue show --json */
    const queueSteps = path.join(dir, 'queue.jsonl');
    const queueResult = await runDevkit(['queue', 'show', '--json'], dir, queueSteps);
    expect(queueResult.exitCode).toBe(0);
    const queueJson = QueueJsonSchema.parse(JSON.parse(queueResult.stdout));
    const queueLines = await readStepLines(queueSteps);
    expect(queueLines).toHaveLength(2);
    expect(queueLines[0]).toMatchObject({
      state: 'running',
      operation: 'queue',
      name: 'Inspect run queue',
      reads: true,
    });
    expect(queueLines[1]?.state).toBe('succeeded');
    if (queueJson.status === 'ok') {
      expect(queueLines[1]?.main).toBe(queueJson.waiters?.length);
      expect(queueLines[1]?.result).toEqual({
        kind: 'numbers',
        items: [
          { name: 'Running', value: queueJson.holders?.length },
          { name: 'Places', value: queueJson.concurrentRuns },
          { name: 'Raised', value: queueJson.raises?.length },
        ],
      });
    }

    /* run history --json */
    const historySteps = path.join(dir, 'history.jsonl');
    const historyResult = await runDevkit(
      ['run', 'history', '--all-projects', '--limit', '5', '--json'],
      dir,
      historySteps,
    );
    expect(historyResult.exitCode).toBe(0);
    const historyJson = HistoryJsonSchema.parse(JSON.parse(historyResult.stdout));
    const expectedRuns = historyJson.histories.reduce(
      (sum, entry) => sum + entry.totalRuns,
      0,
    );
    const historyLines = await readStepLines(historySteps);
    expect(historyLines).toHaveLength(2);
    expect(historyLines[0]).toMatchObject({
      state: 'running',
      operation: 'run history',
      name: 'Inspect run history',
      reads: true,
    });
    expect(historyLines[1]).toMatchObject({
      id: historyLines[0]?.id,
      state: 'succeeded',
      main: expectedRuns,
    });
    expect(historyLines[1]?.result?.total).toBe(historyJson.histories.length);

    /* preview add (dry-run without --confirm against a minimal .tgz archive + consumer) */
    const pkgDir = path.join(dir, 'package');
    const archivePath = path.join(dir, 'demo-pkg-1.2.3.tgz');
    const consumerDir = path.join(dir, 'consumer');
    await mkdir(pkgDir, { recursive: true });
    await mkdir(consumerDir, { recursive: true });
    await writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'demo-pkg', version: '1.2.3' }),
    );
    const pack = await runProcess(
      ['tar', '-czf', archivePath, '-C', dir, 'package'],
      dir,
    );
    expect(pack.exitCode).toBe(0);
    await writeFile(
      path.join(consumerDir, 'package.json'),
      JSON.stringify({
        name: 'demo-consumer',
        version: '0.1.0',
        dependencies: { 'demo-pkg': '1.0.0' },
      }),
    );
    const previewSteps = path.join(dir, 'preview.jsonl');
    const previewResult = await runDevkit(
      ['preview', 'add', archivePath, consumerDir],
      dir,
      previewSteps,
    );
    expect(previewResult.exitCode).toBe(0);
    const previewLines = await readStepLines(previewSteps);
    expect(previewLines).toHaveLength(2);
    expect(previewLines[0]).toMatchObject({
      state: 'running',
      operation: 'preview add',
      name: 'Preview package',
      reads: true,
    });
    expect(previewLines[1]).toMatchObject({
      id: previewLines[0]?.id,
      state: 'succeeded',
      place: 'demo-pkg',
      main: '1.2.3',
    });
  });

  test('undescribed commands write two plain step lines, and help or --dry-run write none', async () => {
    const dir = await tempRoot('devkit-steps-generic-');

    /* Undescribed terminal command (`status --brief`) and dispatched command (`preview`). */
    const statusSteps = path.join(dir, 'status.jsonl');
    const statusResult = await runDevkit(['status', '--brief'], dir, statusSteps);
    expect(statusResult.exitCode).toBe(0);
    const statusLines = await readStepLines(statusSteps);
    expect(statusLines).toHaveLength(2);
    expect(statusLines[0]).toMatchObject({
      state: 'running',
      program: 'devkit',
      title: 'DevKit',
      operation: 'status',
    });
    expect(statusLines[0]?.name).toBeUndefined();
    expect(statusLines[1]).toMatchObject({
      id: statusLines[0]?.id,
      state: 'succeeded',
    });

    const previewListSteps = path.join(dir, 'preview-list.jsonl');
    const previewListResult = await runDevkit(['preview', dir], dir, previewListSteps);
    expect(previewListResult.exitCode).toBe(0);
    const previewListLines = await readStepLines(previewListSteps);
    expect(previewListLines).toHaveLength(2);
    expect(previewListLines[0]).toMatchObject({
      state: 'running',
      program: 'devkit',
      title: 'DevKit',
      operation: 'preview',
    });
    expect(previewListLines[0]?.name).toBeUndefined();
    expect(previewListLines[1]?.state).toBe('succeeded');

    /* Help, version, and --dry-run must never write any step line. */
    const skippedSteps = path.join(dir, 'skipped.jsonl');
    for (const args of [
      ['--help'],
      ['--version'],
      ['run', '--help'],
      ['queue', '--help'],
      ['quality', 'stamp', '--help'],
      ['preview', '--help'],
      ['process', '--help'],
      ['status', '--help'],
      ['local-check-cache-plan', '--dry-run'],
    ]) {
      const result = await runDevkit(args, dir, skippedSteps);
      expect(result.exitCode).toBe(0);
    }
    expect(await readStepLines(skippedSteps)).toEqual([]);
  });

  test('a command that runs until it is stopped is no step, as text and as JSON', async () => {
    for (const command of ['dev', 'process'])
      for (const flag of ['-f', '--follow']) {
        expect(shouldSkipDevkitStep(command, ['logs', 'api', flag])).toBe(true);
        expect(shouldSkipDevkitStep(command, ['logs', 'api'])).toBe(false);
      }

    const dir = await tempRoot('devkit-steps-serving-');
    const program = path.join(dir, 'apps.ts');
    const at = (file: string) =>
      JSON.stringify(path.resolve(import.meta.dir, '../src', file));
    await writeFile(
      program,
      `import { defineCliCommand } from ${JSON.stringify(Bun.resolveSync('stitchkit/cli', import.meta.dir))};
import { z } from ${JSON.stringify(Bun.resolveSync('zod', import.meta.dir))};
import { runTerminalCli } from ${at('terminal/terminal-cli.ts')};
await runTerminalCli({
  name: 'apps',
  version: '1.0.0',
  description: 'Fixture',
  commands: [defineCliCommand({
    name: 'logs',
    description: 'Read or follow',
    input: z.strictObject({ follow: z.boolean().default(false) }),
    output: z.strictObject({ lines: z.number() }),
    handler: () => ({ lines: 1 }),
  })],
});
`,
    );
    for (const [index, { args, lines }] of [
      { args: ['logs'], lines: 2 },
      { args: ['logs', '--json'], lines: 2 },
      { args: ['logs', '--follow'], lines: 0 },
      { args: ['logs', '--follow', '--json'], lines: 0 },
    ].entries()) {
      const steps = path.join(dir, `serving-${index}.jsonl`);
      const result = await runProcess(['bun', '--no-env-file', program, ...args], dir, {
        exact: true,
        environment: buildEnvironment(steps),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(await readStepLines(steps), args.join(' ')).toHaveLength(lines);
    }
  });

  test('stdout, stderr, and exit code are byte-for-byte identical with and without STITCHKIT_STEPS', async () => {
    const dir = await tempRoot('devkit-steps-parity-');
    const cases: readonly (readonly string[])[] = [
      [
        'run',
        '--label',
        'parity-ok',
        '--kind',
        'test',
        '--observe-only',
        '--',
        'bun',
        '-e',
        'process.stdout.write("out\\n"); process.stderr.write("err\\n");',
      ],
      ['run', '--label', 'parity-bad'],
      ['preview', dir, '--json'],
      ['status', '--brief', '--json'],
    ];

    /* How long the run took is measured, so two runs say it differently. */
    const untimed = (text: string) =>
      text.replace(/run time: [\d.]+ s/u, 'run time: measured');
    for (const [index, args] of cases.entries()) {
      const stepsFile = path.join(dir, `parity-${index}.jsonl`);
      const withoutSteps = await runDevkit(args, dir, null);
      const withSteps = await runDevkit(args, dir, stepsFile);
      expect(withSteps.exitCode).toBe(withoutSteps.exitCode);
      expect(withSteps.stdout).toBe(withoutSteps.stdout);
      expect(untimed(withSteps.stderr)).toBe(untimed(withoutSteps.stderr));
      expect(await readStepLines(stepsFile)).toHaveLength(2);
    }
  });

  test('devkit quality check writes accurate step counts against a minimal declared tree', async () => {
    const dir = await tempRoot('devkit-steps-quality-check-');
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'src/index.ts'), 'export const answer = 42;\n');
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'mini-check', version: '0.1.0', private: true }),
    );
    await writeFile(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true },
        include: ['src'],
      }),
    );
    await writeFile(
      path.join(dir, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/mini-check', policy: 'own-private' },
        rules: {
          noBiomeProfile: 'minimal fixture without biome',
          scan: { roots: ['src'] },
        },
      }),
    );

    await symlink(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'));

    const stepsFile = path.join(dir, 'quality-check.jsonl');
    const result = await runDevkit(['quality', 'check'], dir, stepsFile);
    expect(result.exitCode).toBe(0);
    const lines = await readStepLines(stepsFile);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      state: 'running',
      operation: 'quality check',
      name: 'Check repository quality',
      reads: true,
      place: path.basename(dir),
    });
    expect(lines[1]?.state).toBe('succeeded');
    expect(typeof lines[1]?.main).toBe('string');
    expect(String(lines[1]?.main)).toMatch(/^[1-9]\d* of [1-9]\d*$/u);
    const items = lines[1]?.result?.items ?? [];
    expect(items).toContainEqual({ name: 'Failed', value: 0 });
    expect(items.some((item) => item.name === 'Skipped')).toBe(true);
    expect(items.some((item) => item.name === 'Passed')).toBe(false);

    /* A tree without a valid passport refuses quality check with QUALITY_CHECK_FAILED. */
    const refusedDir = await tempRoot('devkit-steps-quality-check-refused-');
    const refusedSteps = path.join(refusedDir, 'refused.jsonl');
    const refused = await runDevkit(['quality', 'check'], refusedDir, refusedSteps);
    expect(refused.exitCode).toBe(1);
    const refusedLines = await readStepLines(refusedSteps);
    expect(refusedLines).toHaveLength(2);
    expect(refusedLines[1]).toMatchObject({
      id: refusedLines[0]?.id,
      state: 'refused',
      code: 'QUALITY_CHECK_FAILED',
    });
  });

  test('a backlog check that found something did its work, and one that could not run is refused', async () => {
    const { root: dir, tasks, create } = await taskBacklog();
    await create('one-format');
    await writeFile(path.join(dir, 'package.json'), '{"name":"tasks","private":true}');
    await symlink(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    const ended = async (name: string) => {
      const file = path.join(dir, `${name}.jsonl`);
      const { exitCode, stdout } = await runDevkit(['quality', 'backlog'], dir, file);
      return { exitCode, said: stdout, step: (await readStepLines(file)).at(-1) };
    };
    expect(await ended('clean')).toMatchObject({
      said: expect.stringContaining('✅ backlog contract'),
      exitCode: 0,
      step: { state: 'succeeded', main: '0 findings' },
    });

    const task = '---\nstatus: done\ntitle: A row\n---\n';
    await writeFile(path.join(tasks, 'inbox/2026-01-01-a-row.md'), task);
    const found = await ended('found');
    expect(found).toMatchObject({ exitCode: 1, step: { state: 'succeeded' } });
    expect(String(found.step?.main)).toMatch(/^[1-9]\d* findings?$/u);

    await writeFile(path.join(dir, '.passport.json'), '{');
    const broken = await ended('broken');
    expect(broken.exitCode).not.toBe(0);
    expect(broken.step?.state).toBe('refused');
  });

  test('devkit process list writes list summary matching JSON entries', async () => {
    const dir = await tempRoot('devkit-steps-process-list-');
    const stepsFile = path.join(dir, 'process-list.jsonl');
    const result = await runDevkit(['process', 'list', '--json'], REPO_ROOT, stepsFile);
    const lines = await readStepLines(stepsFile);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      state: 'running',
      operation: 'process list',
      name: 'List managed processes',
      reads: true,
    });
    if (result.exitCode === 0) {
      const entries = ProcessListJsonSchema.parse(JSON.parse(result.stdout));
      expect(lines[1]?.state).toBe('succeeded');
      expect(lines[1]?.main).toBe(entries.length);
      expect(lines[1]?.result?.kind).toBe('list');
      expect(lines[1]?.result?.total).toBe(entries.length);
    } else {
      expect(['refused', 'failed']).toContain(lines[1]?.state ?? '');
      expect(typeof lines[1]?.code).toBe('string');
    }
  });
});
