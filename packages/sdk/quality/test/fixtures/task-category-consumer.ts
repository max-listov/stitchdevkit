import { expect } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';

/** Exercise the installed public subpath and executable in the consumer that owns them. */
export async function verifyTaskCategoryConsumer(consumer: string): Promise<void> {
  await writeFile(
    path.join(consumer, 'category-browser.ts'),
    `
import { TaskCategorySchema, TASK_CATEGORIES, type TaskCategory } from 'stitchdevkit/quality/backlog/browser';
const category: TaskCategory = 'feature';
if (TaskCategorySchema.parse(category) !== category || TaskCategorySchema.safeParse('idea').success || TASK_CATEGORIES.length !== 5) throw new Error('Wrong public category');
console.log('packed-browser-category-ok');
`,
  );
  const built = await runProcess(
    [
      process.execPath,
      'build',
      '--target=browser',
      '--outfile=category-browser.js',
      'category-browser.ts',
    ],
    consumer,
  );
  expect(built.exitCode, built.stderr).toBe(0);
  expect(await readFile(path.join(consumer, 'category-browser.js'), 'utf8')).not.toMatch(
    /(?:require\(|from\s*)["'](?:node:|bun["'])/,
  );
  const browser = await runProcess([process.execPath, 'category-browser.js'], consumer);
  expect(browser.exitCode, browser.stderr).toBe(0);
  expect(browser.stdout).toContain('packed-browser-category-ok');

  await writeFile(
    path.join(consumer, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/consumer' },
      rules: {
        requiredFields: [{ field: 'owner', since: '2027-01-01' }],
      },
    }),
  );
  await mkdir(path.join(consumer, 'docs/backlog/planned'), { recursive: true });
  const file = path.join(consumer, 'docs/backlog/planned/2026-11-04-result.md');
  const original =
    '---\ntitle: A consumer task\ndescription: It is broken\nstatus: planned\ncreated: 2026-11-04 18:00 +07:00\nupdated: 2026-11-04 18:00 +07:00\nparticipants:\n  - role: authored\n    harness: Harness\n    model: Model\n    at: 2026-11-04 18:00 +07:00\ncategory: fix\npriority: normal\n---\n\nThe authored body.\n';
  await writeFile(file, original);
  const run = (...args: string[]) =>
    runProcess(
      [process.execPath, 'node_modules/.bin/devkit', 'quality', 'backlog', '.', ...args],
      consumer,
    );
  const refusal = await run();
  expect(refusal.exitCode).toBe(1);
  expect(refusal.stdout).toContain('category-outside-vocabulary');
  expect((await run('--write')).exitCode).toBe(0);
  expect(await readFile(file, 'utf8')).toBe(
    original.replace('category: fix', 'category: bug'),
  );
  expect((await run()).exitCode).toBe(0);
  const unknown = original.replace('category: fix', 'category: idea');
  await writeFile(file, unknown);
  expect((await run('--write')).exitCode).toBe(1);
  expect(await readFile(file, 'utf8')).toBe(unknown);
  await writeFile(
    path.join(consumer, '.passport.json'),
    JSON.stringify({ schemaVersion: 1, identity: { repositoryId: 'example/consumer' } }),
  );
  const unclassified = original.replace('category: fix\npriority: normal\n', '');
  await writeFile(file, unclassified);
  const required = await run('--write');
  expect(required.exitCode).toBe(1);
  expect(required.stdout).toContain('category is required of tasks by updated');
  expect(required.stdout).toContain('priority is required of tasks by updated');
  expect(await readFile(file, 'utf8')).toBe(unclassified);
  const doctor = await runProcess(
    [process.execPath, 'node_modules/.bin/devkit', 'doctor', '--backlogs', '.', '--json'],
    consumer,
  );
  expect(doctor.exitCode, doctor.stderr).toBe(0);
  expect(JSON.parse(doctor.stdout)).toMatchObject({
    schema: 'backlog-classification/v1',
    projects: [
      { status: 'examined', counts: { tasks: 1, missingBoth: 1, missingEither: 1 } },
    ],
  });
  const unavailable = await runProcess(
    [
      process.execPath,
      'node_modules/.bin/devkit',
      'doctor',
      '--backlogs',
      'absent',
      '--json',
    ],
    consumer,
  );
  expect(unavailable.exitCode).toBe(1);
  expect(JSON.parse(unavailable.stdout)).toMatchObject({
    projects: [{ status: 'unavailable', counts: null }],
  });
  await writeFile(file, original.replace('category: fix', 'category: bug'));
}
