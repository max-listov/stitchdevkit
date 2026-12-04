import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const LIBRARY_COMMANDS = path.resolve(import.meta.dir, '../src/library/commands.ts');
const FOLLOW_THROUGH = path.resolve(
  import.meta.dir,
  '../../src/consumer-update/follow-through.ts',
);
const NODE_JOB_RUNNER = path.resolve(
  import.meta.dir,
  '../src/node/job/node-job-runner.ts',
);
const ACCOUNTABILITY_SUPPORT = path.resolve(
  import.meta.dir,
  '../../src/accountability/support.ts',
);
const CONSUMER_UPDATE_CHILD = path.resolve(
  import.meta.dir,
  '../src/consumer-update/child.ts',
);

const INSPECTOR_REPORT_SCRIPT = `
import { writeFileSync } from 'node:fs';
const target = process.argv[2];
if (!target) throw new Error('missing output path');
writeFileSync(target, JSON.stringify({
  inspect: Bun.env.BUN_INSPECT ?? null,
  connectTo: Bun.env.BUN_INSPECT_CONNECT_TO ?? null,
  notify: Bun.env.BUN_INSPECT_NOTIFY ?? null,
  preload: Bun.env.BUN_INSPECT_PRELOAD ?? null,
  kept: Bun.env.KEEP_ME ?? null,
}));
`;

const EXPECTED_STRIPPED = {
  inspect: null,
  connectTo: null,
  notify: null,
  preload: null,
  kept: 'kept',
};

describe('automated child boundaries strip inherited Bun inspector variables', () => {
  test('checkoutCommands, follow-through, node-job-runner, metadataOutput and consumer-update child strip BUN_INSPECT*', async () => {
    const workspace = await tempRoot('inspector-boundaries-');
    const preloadLog = path.join(workspace, 'preload.log');
    const preloadFile = path.join(workspace, 'preload.ts');
    const reporter = path.join(workspace, 'report.ts');
    const driver = path.join(workspace, 'driver.ts');
    const stateRoot = path.join(workspace, 'job-state');
    await mkdir(stateRoot, { recursive: true });
    await writeFile(
      preloadFile,
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(preloadLog)}, \`\${process.pid}\\n\`);\n`,
    );
    await writeFile(reporter, INSPECTOR_REPORT_SCRIPT);

    const outCapture = path.join(workspace, 'capture.json');
    const outTerminal = path.join(workspace, 'terminal.json');
    const outFollowThrough = path.join(workspace, 'follow-through.json');
    const outNodeJob = path.join(workspace, 'node-job.json');
    const outMetadata = path.join(workspace, 'metadata.json');
    const outUpdateChild = path.join(workspace, 'update-child.json');

    await writeFile(
      driver,
      [
        `import { checkoutCommands } from ${JSON.stringify(LIBRARY_COMMANDS)};`,
        `import { shellCommandRunner } from ${JSON.stringify(FOLLOW_THROUGH)};`,
        `import { createNodeJobRunner } from ${JSON.stringify(NODE_JOB_RUNNER)};`,
        `import { metadataOutput } from ${JSON.stringify(ACCOUNTABILITY_SUPPORT)};`,
        `import { startConsumerUpdateChild } from ${JSON.stringify(CONSUMER_UPDATE_CHILD)};`,
        `const workspace = ${JSON.stringify(workspace)};`,
        `const reporter = ${JSON.stringify(reporter)};`,
        'const cmds = checkoutCommands(workspace);',
        `const cap = await cmds.capture([process.execPath, reporter, ${JSON.stringify(outCapture)}]);`,
        "if (cap.exitCode !== 0) throw new Error('capture failed: ' + cap.stderr);",
        `const termCode = await cmds.terminal([process.execPath, reporter, ${JSON.stringify(outTerminal)}]);`,
        "if (termCode !== 0) throw new Error('terminal failed: ' + termCode);",
        'const runner = shellCommandRunner({ bunExecutable: process.execPath });',
        `const ft = await runner({ command: 'bun ' + reporter + ' ' + ${JSON.stringify(outFollowThrough)}, cwd: workspace });`,
        "if (ft.exitCode !== 0) throw new Error('follow-through failed: ' + (ft.outputTail ?? ''));",
        `const jobRunner = createNodeJobRunner({ stateRoot: ${JSON.stringify(stateRoot)}, cwd: workspace });`,
        'const job = await jobRunner.run({',
        "  jobId: 'inspector-check',",
        '  command: process.execPath,',
        `  argv: [reporter, ${JSON.stringify(outNodeJob)}],`,
        '  limits: { timeoutMs: 30_000, reserveMemoryMb: 1 },',
        '  signal: new AbortController().signal,',
        '});',
        "if (job.exitCode !== 0) throw new Error('node job failed: ' + job.exitCode);",
        `const meta = await metadataOutput([process.execPath, reporter, ${JSON.stringify(outMetadata)}], workspace);`,
        "if (meta.exitCode !== 0) throw new Error('metadata failed: ' + meta.exitCode);",
        'const child = await startConsumerUpdateChild({',
        `  argv: [process.execPath, reporter, ${JSON.stringify(outUpdateChild)}],`,
        '  cwd: workspace,',
        '});',
        'const childCode = await child.exited;',
        "if (childCode !== 0) throw new Error('update child failed: ' + childCode);",
      ].join('\n'),
    );

    const injected = {
      KEEP_ME: 'kept',
      BUN_INSPECT: 'ws://127.0.0.1:0/devkit-test',
      BUN_INSPECT_CONNECT_TO: `unix://${path.join(workspace, 'stale.sock')}`,
      BUN_INSPECT_NOTIFY: `unix://${path.join(workspace, 'notify.sock')}`,
      BUN_INSPECT_PRELOAD: preloadFile,
    };

    const ran = await runProcess([process.execPath, driver], workspace, {
      environmentWith: injected,
      timeoutMs: 60_000,
    });
    expect(ran.exitCode, ran.stderr).toBe(0);

    for (const file of [
      outCapture,
      outTerminal,
      outFollowThrough,
      outNodeJob,
      outMetadata,
      outUpdateChild,
    ]) {
      expect(JSON.parse(await readFile(file, 'utf8')), path.basename(file)).toEqual(
        EXPECTED_STRIPPED,
      );
    }
    /* Preload ran once in the outer driver process and in zero spawned children. */
    expect((await readFile(preloadLog, 'utf8')).trim().split('\n')).toHaveLength(1);
  }, 90_000);
});
