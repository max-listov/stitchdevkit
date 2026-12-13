import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runEveryReleaseGate } from '../src/plan/gate-execution.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const bun = process.execPath;
const quoted = (value: string) => JSON.stringify(value);
/** Appends `<name>:<mark>` to the trace, in the order the gates reach it. */
const trace = (file: string, name: string, mark: string) =>
  `require('node:fs').appendFileSync(${quoted(file)},${quoted(`${name}:${mark}\n`)});`;
/** Exits 1 unless the file appears within the bound, which turns a barrier into a red gate. */
const awaitFile = (file: string) =>
  `const until=Date.now()+20000;while(!(await Bun.file(${quoted(file)}).exists())){if(Date.now()>until)process.exit(1);await Bun.sleep(20);}`;

test('a gate of a later wave starts when its own dependency has passed, while the earlier wave still runs', async () => {
  const fixture = await createReleaseFixture();
  const log = path.join(fixture.root, 'gates.trace');
  const released = path.join(fixture.root, 'released');
  await writeFile(log, '');
  const project = boundReleaseProject({
    ...fixture.project,
    componentCommands: {
      gates: {
        /* Wave 1. It ends only after `follows`, of wave 2, has run. */
        held: {
          executable: bun,
          args: ['-e', `${awaitFile(released)}${trace(log, 'held', 'end')}`],
          phase: 'validate',
          dependsOn: [],
        },
        quick: {
          executable: bun,
          args: ['-e', trace(log, 'quick', 'end')],
          phase: 'validate',
          dependsOn: [],
        },
        follows: {
          executable: bun,
          args: [
            '-e',
            `${trace(log, 'follows', 'end')}await Bun.write(${quoted(released)},'');`,
          ],
          phase: 'validate',
          dependsOn: ['quick'],
        },
      },
      builds: {},
    },
  });
  expect(await runEveryReleaseGate({ project, projectRoot: fixture.root })).toEqual([
    'held',
    'quick',
    'follows',
  ]);
  expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual([
    'quick:end',
    'follows:end',
    'held:end',
  ]);
}, 60_000);

test('no validate gate starts before every prepare gate has passed', async () => {
  const fixture = await createReleaseFixture();
  const log = path.join(fixture.root, 'gates.trace');
  await writeFile(log, '');
  const project = boundReleaseProject({
    ...fixture.project,
    componentCommands: {
      gates: {
        generate: {
          executable: bun,
          args: ['-e', `await Bun.sleep(300);${trace(log, 'generate', 'end')}`],
          phase: 'prepare',
          dependsOn: [],
        },
        check: {
          executable: bun,
          args: ['-e', trace(log, 'check', 'start')],
          phase: 'validate',
          dependsOn: [],
        },
      },
      builds: {},
    },
  });
  await runEveryReleaseGate({ project, projectRoot: fixture.root });
  expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual([
    'generate:end',
    'check:start',
  ]);
}, 60_000);

test('a failed gate stops what depends on it and every later wave, and the run names its wave', async () => {
  const fixture = await createReleaseFixture();
  const log = path.join(fixture.root, 'gates.trace');
  await writeFile(log, '');
  const project = boundReleaseProject({
    ...fixture.project,
    componentCommands: {
      gates: {
        broken: {
          executable: bun,
          args: ['-e', 'process.exit(7)'],
          phase: 'validate',
          dependsOn: [],
        },
        peer: {
          executable: bun,
          args: ['-e', `await Bun.sleep(300);${trace(log, 'peer', 'end')}`],
          phase: 'validate',
          dependsOn: [],
        },
        dependent: {
          executable: bun,
          args: ['-e', trace(log, 'dependent', 'end')],
          phase: 'validate',
          dependsOn: ['broken'],
        },
        later: {
          executable: bun,
          args: ['-e', trace(log, 'later', 'end')],
          phase: 'validate',
          dependsOn: ['peer'],
        },
      },
      builds: {},
    },
  });
  const failure = await runEveryReleaseGate({ project, projectRoot: fixture.root }).catch(
    (error: unknown) => error,
  );
  if (!(failure instanceof AggregateError)) throw new Error('expected the wave failure');
  expect(failure.message).toStartWith(
    'Release gate wave 1 failed: broken: Command failed (7): ',
  );
  expect(failure.errors).toHaveLength(1);
  expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual(['peer:end']);
}, 60_000);
