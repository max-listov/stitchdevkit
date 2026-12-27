import { expect, spyOn, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  operatorLine,
  withDiagnosticCommandOutput,
} from '../src/engine/command-output.ts';

const SOURCE = path.resolve(import.meta.dir, '../src');
/** What does the work of a release; the commands that print its answer lie outside. */
const WORK = ['adapters', 'build', 'engine', 'plan', 'probes', 'progress', 'transports'];
/** Steps a command with its own answer runs before or around that work. */
const SHARED_STEPS = [
  'release/check.ts',
  'runner/local-check.ts',
  'runner/local-check-gates.ts',
  'runner/pre-deploy-check.ts',
  'runner/auto-deploy.ts',
  'runner/auto-deploy-execution.ts',
  'node/run-place-acquire.ts',
  'node/run-place.ts',
  'node/run-place-command.ts',
];
/** Programs of their own, or the text of one, whose standard output is their answer. */
const PROGRAMS = new Set([
  'plan/serving-composition.ts',
  'transports/hosted-origin.ts',
  'transports/target-origin-probe-cli.ts',
]);

test('a line for the operator goes beside a machine answer, never into it', async () => {
  const out = spyOn(console, 'log').mockImplementation(() => {});
  const beside = spyOn(console, 'error').mockImplementation(() => {});
  try {
    operatorLine('to a person');
    await withDiagnosticCommandOutput(async () => operatorLine('beside the answer'));
    expect(out.mock.calls).toEqual([['to a person']]);
    expect(beside.mock.calls).toEqual([['beside the answer']]);
  } finally {
    out.mockRestore();
    beside.mockRestore();
  }
});

test('what does the work of a release writes its lines that way', async () => {
  const written: string[] = [];
  const read: string[] = [];
  for (const work of [...WORK.map((folder) => `${folder}/**/*.ts`), ...SHARED_STEPS])
    for await (const file of new Bun.Glob(work).scan({ cwd: SOURCE })) {
      if (PROGRAMS.has(file)) continue;
      read.push(file);
      const text = await readFile(path.join(SOURCE, file), 'utf8');
      if (file !== 'engine/command-output.ts' && /\bconsole\.log[(),;]/.test(text))
        written.push(file);
    }
  expect(read).toContain('build/release-build-waves.ts');
  expect(written).toEqual([]);
});
