import { expect, test } from 'bun:test';
import type { HeldNodeRun } from '../src/node/held-run.ts';
import { admitScriptRun } from '../src/node/script-run.ts';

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
      argv: [process.execPath, '--no-env-file', '/x/gate.ts', '--only', 'unit'],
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
      { held: () => null, run: async () => ({ status: 'ran', exitCode: 0 }) },
    ),
  ).rejects.toThrow('script-run-wait-invalid');
});
