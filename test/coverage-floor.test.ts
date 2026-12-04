import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  COVERAGE_LAYERS,
  enforceCoverageFloors,
  evaluateCoverage,
  layerOf,
  parseLcov,
  SUBPROCESS_ENTRY_POINTS,
  TYPE_ONLY_MODULES,
} from '../scripts/coverage-floor.ts';
import {
  coverageTestCommand,
  isolatedTestEnvironment,
  TEST_TIMINGS_OUT_ENVIRONMENT,
  testWorkers,
} from '../scripts/coverage-test-run.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/** One lcov record with `hit` of `found` lines covered. */
function record(file: string, found: number, hit: number): string {
  const lines = Array.from(
    { length: found },
    (_unused, index) => `DA:${index + 1},${index < hit ? 1 : 0}`,
  );
  return [`SF:${file}`, ...lines, 'end_of_record'].join('\n');
}

describe('coverage floors', () => {
  test('worker order and repeated records do not change the executable-line union', () => {
    const file = 'packages/sdk/release/src/example.ts';
    const a = [`SF:${file}`, 'DA:1,1', 'DA:2,0', 'end_of_record'].join('\n');
    const b = [`SF:${file}`, 'DA:2,1', 'DA:3,0', 'end_of_record'].join('\n');
    for (const records of [
      [a, b],
      [b, a],
      [a, b, a],
      [b, b, a],
    ]) {
      expect(parseLcov(records.join('\n')).get(file)).toEqual({ found: 3, hit: 2 });
    }
  });
  test('reads hit and missed lines per file', () => {
    const report = parseLcov(
      [
        record('packages/sdk/release/src/transports/transports.ts', 10, 9),
        record('packages/sdk/src/suite.ts', 4, 4),
      ].join('\n'),
    );
    expect(report.get('packages/sdk/release/src/transports/transports.ts')).toEqual({
      found: 10,
      hit: 9,
    });
    expect(report.get('packages/sdk/src/suite.ts')).toEqual({ found: 4, hit: 4 });
  });

  /*
   * The run is split across worker processes, so one module is reported once
   * per worker that loaded it — each with only the lines that worker ran.
   * Keeping whichever record arrived last made the measurement depend on
   * test-file ordering: an unrelated new test file could move a layer's
   * denominator and fail a floor while nothing about the code had changed.
   */
  test('merges the same file reported by several workers', () => {
    const file = 'packages/sdk/release/src/probes/mcp.ts';
    const firstWorker = [`SF:${file}`, 'DA:1,1', 'DA:2,0', 'DA:3,0', 'end_of_record'];
    const secondWorker = [`SF:${file}`, 'DA:1,0', 'DA:2,4', 'DA:3,0', 'end_of_record'];

    const report = parseLcov([...firstWorker, ...secondWorker].join('\n'));

    /* Covered by either worker counts as covered, and lines are not doubled. */
    expect(report.get(file)).toEqual({ found: 3, hit: 2 });
  });

  /*
   * The whole reason for layers: a file belongs to the most specific one that
   * owns it, so a well-covered core cannot deployment in for the transport edge.
   */
  test('assigns each file to its most specific layer', () => {
    expect(layerOf('packages/sdk/release/src/transports/transports.ts')?.id).toBe(
      'release-transport',
    );
    expect(layerOf('packages/sdk/release/src/engine/release.ts')?.id).toBe(
      'release-engine',
    );
    expect(layerOf('packages/sdk/release/src/contract/project.ts')?.id).toBe(
      'release-core',
    );
    expect(layerOf('docs/architecture/release-engine.md')).toBeNull();
  });

  test('fails the layer that fell, not the average', () => {
    const engine = COVERAGE_LAYERS.find((layer) => layer.id === 'release-engine');
    const transport = COVERAGE_LAYERS.find((layer) => layer.id === 'release-transport');
    if (!engine || !transport) throw new Error('Layer fixture is unavailable');
    const failures = evaluateCoverage({
      log: () => undefined,
      declaredSources: [],
      report: parseLcov(
        [
          /* A large, fully covered core would carry any repository-wide average. */
          record('packages/sdk/release/src/engine/release.ts', 1000, 1000),
          record('packages/sdk/release/src/transports/transports.ts', 100, 10),
        ].join('\n'),
      ),
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('release-transport covers 10.0%');
    expect(failures[0]).toContain(`below its ${transport.minimumLines}% floor`);
    expect(failures[0]).toContain('transports.ts 10.0%');
  });

  /*
   * Below the floor with tests that never ran is not the same statement as
   * below the floor. The first is a machine that could not measure this layer;
   * the second is code that lost coverage.
   *
   * The message said exactly that and the verdict contradicted it: the layer
   * went into the failures anyway, so the honest sentence printed above an exit
   * code that disagreed with it. A privileged release run skips the twelve
   * tests needing cgroups, `scripts` lands about two points lower there, and the
   * floor sits inside that gap — the same tree passed at 0.81.25 and failed at
   * 0.81.26 on eight renamed lines that touched no branch.
   */
  test('a layer whose tests did not run is not judged, and says so', () => {
    const lines: string[] = [];
    const failures = evaluateCoverage({
      log: (line) => lines.push(line),
      declaredSources: [],
      skipped: ['a test needing cgroups', 'another needing systemd'],
      report: parseLcov(
        [
          record('packages/sdk/release/src/engine/release.ts', 1000, 1000),
          record('packages/sdk/release/src/transports/transports.ts', 100, 10),
        ].join('\n'),
      ),
    });
    expect(failures).toEqual([]);
    const notice = lines.find((line) => line.startsWith('? '));
    expect(notice).toContain('release-transport covers 10.0%');
    expect(notice).toContain('not a statement about the code');
    expect(notice).toContain('a test needing cgroups');
  });

  /* The other half, and the one that keeps the floor a floor. */
  test('a layer below its floor where every test ran is still a failure', () => {
    const lines: string[] = [];
    const failures = evaluateCoverage({
      log: (line) => lines.push(line),
      declaredSources: [],
      skipped: [],
      report: parseLcov(
        [
          record('packages/sdk/release/src/engine/release.ts', 1000, 1000),
          record('packages/sdk/release/src/transports/transports.ts', 100, 10),
        ].join('\n'),
      ),
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('below its');
    expect(lines.some((line) => line.startsWith('? '))).toBe(false);
  });

  /*
   * A module no test imports produces no record at all, so a percentage cannot
   * describe it. Silence there would read as coverage.
   */
  test('names a declared module that no test reaches', () => {
    const failures = evaluateCoverage({
      log: () => undefined,
      declaredSources: ['packages/sdk/release/src/brand-new.ts'],
      report: parseLcov(record('packages/sdk/release/src/engine/release.ts', 10, 10)),
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('packages/sdk/release/src/brand-new.ts');
  });

  test('accepts a CLI that only ever runs as its own process', () => {
    expect(
      evaluateCoverage({
        log: () => undefined,
        declaredSources: ['packages/sdk/quality/src/semantic-cli.ts'],
        report: parseLcov(record('packages/sdk/quality/src/report.ts', 10, 10)),
      }),
    ).toEqual([]);
  });

  test('accepts a machine-level acceptance executable run outside the covered suite', () => {
    expect(
      evaluateCoverage({
        log: () => undefined,
        declaredSources: ['scripts/live-log-wire-acceptance.ts'],
        report: parseLcov(record('scripts/install-idempotence.ts', 10, 10)),
      }),
    ).toEqual([]);
  });

  test('accepts the runtime-owner consumer copied into the packaged release smoke', () => {
    expect(
      evaluateCoverage({
        log: () => undefined,
        declaredSources: ['scripts/packaged-runtime-owner-consumer.ts'],
        report: parseLcov(record('scripts/packaged-runtime-owner-smoke.ts', 10, 10)),
      }),
    ).toEqual([]);
  });

  /*
   * The layer roots are real directories, and a floor over a directory that
   * moved or emptied would pass by describing nothing. Reading a report against
   * the actual tree keeps the declaration and the repository in step.
   */
  test('measures the real source tree it declares', async () => {
    const coverageDir = await tempRoot('devkit-floor-fixture-');
    await writeFile(
      path.join(coverageDir, 'lcov.info'),
      record('packages/sdk/release/src/engine/release.ts', 10, 10),
    );
    const failures = await enforceCoverageFloors(coverageDir, () => undefined);
    const unreached = failures.find((failure) => failure.startsWith('No test loads'));
    expect(unreached).toContain('packages/sdk/release/src/contract/project.ts');
    expect(unreached).not.toContain('packages/sdk/quality/src/semantic-cli.ts');
  });
});

test('the covered suite runs parallel workers with a generous per-test timeout', () => {
  const command = coverageTestCommand('/tmp/cov', 8);
  expect(command).toContain('--isolate');
  expect(command).toContain('--parallel=8');
  // Without a count the run takes the budget's, which an operator's export does not leak into a test.
  expect(coverageTestCommand('/tmp/cov')).toContain(`--parallel=${testWorkers()}`);
  const timeoutIndex = command.indexOf('--timeout');
  expect(timeoutIndex).toBeGreaterThan(-1);
  expect(command[timeoutIndex + 1]).toBe('300000');
  expect(command).toContain('--coverage-dir=/tmp/cov');
});

test('commands without owned scratch never use a global runtime transpiler cache', () => {
  const environment = isolatedTestEnvironment({ PATH: '/usr/bin', HOME: '/root' });
  expect(environment.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe('0');
  expect(environment.PATH).toBe('/usr/bin');
});

test('gate-owned installs cache only inside the gate scratch', () => {
  const environment = isolatedTestEnvironment(
    { PATH: '/usr/bin', HOME: '/root', BUN_INSTALL_CACHE_DIR: '/shared/cache' },
    '/tmp/gate-owned',
  );
  expect(environment.BUN_INSTALL_CACHE_DIR).toBe('/tmp/gate-owned/bun-install-cache');
  expect(environment.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(
    '/tmp/gate-owned/transpiler-cache',
  );
  expect(environment.HOME).toBe('/root');
});

test('a PM2 daemon a test starts lives in the gate scratch, not in a home', () => {
  /*
   * An engine under test asks PM2 about the node, and PM2 answers by starting a
   * daemon in PM2_HOME — the caller's home when nothing says otherwise, where no
   * run ever stops it. In the scratch, the scratch's release stops it.
   */
  const environment = isolatedTestEnvironment(
    { PATH: '/usr/bin', HOME: '/root', PM2_HOME: '/root/.pm2' },
    '/tmp/gate-owned',
  );
  expect(environment.PM2_HOME).toBe('/tmp/gate-owned/pm2-home');
  expect(environment.HOME).toBe('/root');
});

/*
 * Who checks the checker's own exemptions.
 *
 * Two lists excuse a module from "no test loads this, so no floor can describe
 * it", and until now each entry was justified by a sentence beside it. Prose is
 * the one thing nothing in this suite examines: the author is both the
 * measurement and its acceptance. The failure it hides is quiet and permanent —
 * a renamed or deleted file leaves an exemption that excuses nothing, and an
 * entry outside every declared layer excuses nothing either, because the file
 * was never in any denominator to begin with. This repository already refuses
 * an exemption that excuses nothing in its publication gate; the same rule had
 * simply never been pointed here.
 */
describe('the exemptions this gate grants itself', () => {
  const exempted = [...SUBPROCESS_ENTRY_POINTS, ...TYPE_ONLY_MODULES];

  test('every exempted module is a file that exists', async () => {
    const missing: string[] = [];
    for (const file of exempted) {
      if (!(await Bun.file(path.resolve(import.meta.dir, '..', file)).exists())) {
        missing.push(file);
      }
    }
    expect(missing).toEqual([]);
  });

  /* An exemption for a file no layer covers excuses nothing and hides the next real one. */
  test('every exempted module lies inside a layer that could have judged it', () => {
    expect(exempted.filter((file) => layerOf(file) === null)).toEqual([]);
  });

  test('every type-only exemption erases to zero runtime code', async () => {
    const transpiler = new Bun.Transpiler({ loader: 'ts', minifyWhitespace: true });
    expect(transpiler.transformSync('export interface Fixture { value: string }')).toBe(
      '',
    );
    expect(transpiler.transformSync('export function fixture() { return 1; }')).not.toBe(
      '',
    );
    for (const file of TYPE_ONLY_MODULES) {
      const source = await Bun.file(path.resolve(import.meta.dir, '..', file)).text();
      expect(transpiler.transformSync(source), file).toBe('');
    }
  });

  /* A module cannot be both a subprocess entry point and a declaration of types. */
  test('no module is exempted twice for contradictory reasons', () => {
    const both = SUBPROCESS_ENTRY_POINTS.filter((file) =>
      TYPE_ONLY_MODULES.includes(file),
    );
    expect(both).toEqual([]);
  });

  /* The denominator, so a green here is not a green over an empty list. */
  test('the lists are not empty, so these cases examined something', () => {
    expect(SUBPROCESS_ENTRY_POINTS.length).toBeGreaterThan(10);
    expect(TYPE_ONLY_MODULES.length).toBeGreaterThan(0);
  });
});

test('where a run writes its timings is not handed to the tests inside it', async () => {
  const root = await tempRoot('coverage-timings-env-');
  const environment = isolatedTestEnvironment(
    { [TEST_TIMINGS_OUT_ENVIRONMENT]: path.join(root, 'timings.json'), KEPT: 'yes' },
    root,
  );
  expect(environment[TEST_TIMINGS_OUT_ENVIRONMENT]).toBeUndefined();
  expect(environment.KEPT).toBe('yes');
});

test('isolated test environments suppress ambient color, inspector and enclosing named-run injection', async () => {
  const root = await tempRoot('coverage-color-env-');
  const ambient = {
    PATH: '/usr/bin',
    FORCE_COLOR: '1',
    COLORTERM: 'truecolor',
    BUN_INSPECT: '1',
    BUN_INSPECT_CONNECT_TO: 'ws://127.0.0.1:9229/debug',
    BUN_INSPECT_NOTIFY: 'unix:///tmp/notify.sock',
    BUN_INSPECT_PRELOAD: '/tmp/preload.ts',
    DEVKIT_NAMED_RUN: '28ed767c-4ef9-4324-abaf-3aba5e7de4ce',
    KEPT: 'yes',
  };
  for (const environment of [
    isolatedTestEnvironment(ambient),
    isolatedTestEnvironment(ambient, root),
  ]) {
    expect(environment.NO_COLOR).toBe('1');
    expect(environment.FORCE_COLOR).toBeUndefined();
    expect(environment.COLORTERM).toBeUndefined();
    expect(environment.BUN_INSPECT).toBeUndefined();
    expect(environment.BUN_INSPECT_CONNECT_TO).toBeUndefined();
    expect(environment.BUN_INSPECT_NOTIFY).toBeUndefined();
    expect(environment.BUN_INSPECT_PRELOAD).toBeUndefined();
    expect(environment.DEVKIT_NAMED_RUN).toBeUndefined();
    expect(environment.KEPT).toBe('yes');
  }
});

test('formatPreflight and test/scratch-preload strip inherited Bun inspector variables', async () => {
  const workspace = await tempRoot('gate-inspector-strip-');
  const preloadLog = path.join(workspace, 'preload.log');
  const preloadFile = path.join(workspace, 'preload.ts');
  const reporter = path.join(workspace, 'report.ts');
  const preflightOut = path.join(workspace, 'preflight.json');
  const driver = path.join(workspace, 'driver.ts');
  const scratchTest = path.join(workspace, 'scratch-probe.test.ts');
  const scratchOut = path.join(workspace, 'scratch.json');
  const gatesScript = path.resolve(import.meta.dir, '../scripts/gates.ts');
  const scratchPreload = path.resolve(import.meta.dir, './scratch-preload.ts');

  await writeFile(
    preloadFile,
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(preloadLog)}, \`\${process.pid}\\n\`);\n`,
  );
  await writeFile(
    reporter,
    [
      "import { writeFileSync } from 'node:fs';",
      'const target = process.argv[2];',
      "if (!target) throw new Error('missing output path');",
      'writeFileSync(target, JSON.stringify({',
      '  inspect: Bun.env.BUN_INSPECT ?? null,',
      '  connectTo: Bun.env.BUN_INSPECT_CONNECT_TO ?? null,',
      '  notify: Bun.env.BUN_INSPECT_NOTIFY ?? null,',
      '  preload: Bun.env.BUN_INSPECT_PRELOAD ?? null,',
      '  kept: Bun.env.KEEP_ME ?? null,',
      '}));',
    ].join('\n'),
  );
  await writeFile(
    driver,
    [
      `import { formatPreflight } from ${JSON.stringify(gatesScript)};`,
      `const refusal = await formatPreflight(${JSON.stringify(workspace)}, [process.execPath, ${JSON.stringify(reporter)}, ${JSON.stringify(preflightOut)}]);`,
      'if (refusal !== null) throw new Error(refusal);',
    ].join('\n'),
  );
  await writeFile(
    scratchTest,
    [
      "import { expect, test } from 'bun:test';",
      "import { writeFileSync } from 'node:fs';",
      "test('scratch preload clears BUN_INSPECT*', () => {",
      `  writeFileSync(${JSON.stringify(scratchOut)}, JSON.stringify({`,
      '    inspect: Bun.env.BUN_INSPECT ?? null,',
      '    connectTo: Bun.env.BUN_INSPECT_CONNECT_TO ?? null,',
      '    notify: Bun.env.BUN_INSPECT_NOTIFY ?? null,',
      '    preload: Bun.env.BUN_INSPECT_PRELOAD ?? null,',
      '    kept: Bun.env.KEEP_ME ?? null,',
      '  }));',
      '  expect(Bun.env.BUN_INSPECT_CONNECT_TO).toBeUndefined();',
      '});',
    ].join('\n'),
  );

  const injected = {
    KEEP_ME: 'kept',
    BUN_INSPECT: 'ws://127.0.0.1:0/devkit-test',
    BUN_INSPECT_CONNECT_TO: `unix://${path.join(workspace, 'stale.sock')}`,
    BUN_INSPECT_NOTIFY: `unix://${path.join(workspace, 'notify.sock')}`,
    BUN_INSPECT_PRELOAD: preloadFile,
  };

  const preflightRun = await runProcess([process.execPath, driver], workspace, {
    environmentWith: injected,
    timeoutMs: 30_000,
  });
  expect(preflightRun.exitCode, preflightRun.stderr).toBe(0);
  expect(JSON.parse(await readFile(preflightOut, 'utf8'))).toEqual({
    inspect: null,
    connectTo: null,
    notify: null,
    preload: null,
    kept: 'kept',
  });
  /* Preload ran once in the outer driver process and in zero spawned preflight children. */
  expect((await readFile(preloadLog, 'utf8')).trim().split('\n')).toHaveLength(1);

  const scratchRun = await runProcess(
    [process.execPath, 'test', '--preload', scratchPreload, scratchTest],
    workspace,
    {
      environmentWith: { ...injected, TMPDIR: workspace },
      timeoutMs: 30_000,
    },
  );
  expect(scratchRun.exitCode, scratchRun.stderr).toBe(0);
  expect(JSON.parse(await readFile(scratchOut, 'utf8'))).toEqual({
    inspect: null,
    connectTo: null,
    notify: null,
    preload: null,
    kept: 'kept',
  });
}, 60_000);
