import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { HeldNodeRun } from '../src/node/held-run.ts';
import { accountRunQueueStateRoot } from '../src/node/run-queue-policy.ts';
import { admitScriptRun, SCRIPT_RUN_ENVIRONMENT } from '../src/node/script-run.ts';

const tempRoot = temporaryRoots();

/*
 * Four products carried their own copy of this: a heavy script runs itself again inside the node's
 * place unless it already holds one, with `--wait <seconds>` read from its own arguments.
 */
test('a script inside a place goes on without --wait in its arguments; outside it runs again in one, and a refusal is 75', async () => {
  const held: HeldNodeRun = {
    unit: 'devkit-run-0123456789ab.scope',
    manager: 'system',
    scratchBytes: null,
    cpuPercent: 100,
  };
  expect(
    await admitScriptRun(
      {
        label: 'example-gate',
        kind: 'gate',
        script: '/x/gate.ts',
        args: ['--only', 'unit', '--wait', '60'],
      },
      {
        held: () => held,
        queueHeld: async () => null,
        environment: {},
        run: async () => {
          throw new Error('ran inside a place');
        },
      },
    ),
  ).toEqual({ status: 'inside', args: ['--only', 'unit'] });

  const asked: unknown[] = [];
  const code = await admitScriptRun(
    {
      label: 'example-gate',
      kind: 'gate',
      script: '/x/gate.ts',
      args: ['--only', 'unit', '--wait', '600'],
      interpreterArgs: ['--no-env-file'],
    },
    {
      held: () => null,
      queueHeld: async () => null,
      environment: {},
      run: async (input) => {
        asked.push(input);
        return { status: 'ran', exitCode: 3 };
      },
    },
  );
  expect(code).toEqual({ status: 'ran', exitCode: 3 });
  expect(asked).toEqual([
    expect.objectContaining({
      label: 'example-gate',
      kind: 'gate',
      argv: [
        '/usr/bin/env',
        `${SCRIPT_RUN_ENVIRONMENT}=1`,
        process.execPath,
        '--no-env-file',
        '/x/gate.ts',
        '--only',
        'unit',
      ],
      runtimeMaxSeconds: 7_200,
      wait: { seconds: 600 },
    }),
  ]);

  const said: string[] = [];
  expect(
    await admitScriptRun(
      {
        label: 'example-gate',
        kind: 'gate',
        script: '/x/gate.ts',
        args: [],
        report: (line) => said.push(line),
      },
      {
        held: () => null,
        queueHeld: async () => null,
        environment: {},
        run: async () => ({ status: 'refused', message: 'run-admission-full: …' }),
      },
    ),
  ).toEqual({ status: 'ran', exitCode: 75 });
  expect(said).toEqual(['run-admission-full: …']);

  await expect(
    admitScriptRun(
      {
        label: 'example-gate',
        kind: 'gate',
        script: '/x/gate.ts',
        args: ['--wait', 'soon'],
      },
      {
        held: () => null,
        queueHeld: async () => null,
        environment: {},
        run: async () => ({ status: 'ran', exitCode: 0 }),
      },
    ),
  ).rejects.toThrow('script-run-wait-invalid');
});

test('the script run again, and a script inside a queue-only place, go on inside without asking again', async () => {
  const never = async (): Promise<never> => {
    throw new Error('a second place was asked for');
  };
  for (const deps of [
    { environment: { [SCRIPT_RUN_ENVIRONMENT]: '1' }, queueHeld: async () => null },
    { environment: {}, queueHeld: async () => ({ admissionId: 'held' }) },
  ])
    expect(
      await admitScriptRun(
        {
          label: 'example-gate',
          kind: 'gate',
          script: '/x/gate.ts',
          args: ['--wait', '60', 'x'],
        },
        { held: () => null, run: never, ...deps },
      ),
    ).toEqual({ status: 'inside', args: ['x'] });
});

/*
 * On a node with no run policy there is no place and no scope, and on a queue-only node a place but
 * no scope: in both the script run again could not tell itself from the script that ran it and ran
 * itself again without end (294 copies of one gate in three and a half minutes on a queue-only Mac).
 * A real child on a staged node root of each kind enters twice — the outer script and the one it
 * ran — and the second goes on inside.
 */
test.each(['no run policy', 'a queue-only run policy'])(
  'on a node with %s the script runs again once, not without end',
  async (kind) => {
    const root = await tempRoot('script-run-unmanaged-');
    const log = path.join(root, 'entries.log');
    const probe = path.join(root, 'probe.ts');
    await writeFile(
      probe,
      [
        "import { appendFileSync, readFileSync } from 'node:fs';",
        `import { admitScriptRun } from ${JSON.stringify(path.join(import.meta.dir, '../src/node/script-run.ts'))};`,
        'const log = Bun.argv[2] ?? "";',
        "appendFileSync(log, 'enter\\n');",
        "if (readFileSync(log, 'utf8').split('enter').length > 6) process.exit(9);",
        "const run = await admitScriptRun({ label: 'probe', kind: 'test', script: import.meta.path, args: Bun.argv.slice(2), report: () => {} });",
        "if (run.status === 'ran') process.exit(run.exitCode);",
        "appendFileSync(log, 'inside ' + JSON.stringify(run.args) + '\\n');",
      ].join('\n'),
    );
    const nodeRoot = await tempRoot('script-run-node-');
    if (kind === 'a queue-only run policy') {
      /* The account's queue policy under the staged root, and no run envelope: places without scopes. */
      /* Where the node reads it: the passwd home, which is not `$HOME` under a gate account. */
      const state = await accountRunQueueStateRoot({ DEVKIT_NODE_ROOT: nodeRoot });
      if (state === null)
        throw new Error('this account has no passwd entry for a queue policy');
      await mkdir(state, { recursive: true });
      await writeFile(
        path.join(state, 'run-queue-policy.json'),
        JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns: 2 }),
      );
    }
    const ran = await runProcess(
      [process.execPath, probe, log, '--wait', '60', 'x'],
      root,
      {
        timeoutMs: 60_000,
        environmentWith: {
          DEVKIT_NODE_ROOT: nodeRoot,
          HOME: nodeRoot,
          DEVKIT_NODE_RUN: '',
          DEVKIT_NODE_RUN_QUEUE: '',
          [SCRIPT_RUN_ENVIRONMENT]: '',
        },
      },
    );
    expect(ran.exitCode).toBe(0);
    expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual([
      'enter',
      'enter',
      `inside ${JSON.stringify([log, 'x'])}`,
    ]);
  },
);
