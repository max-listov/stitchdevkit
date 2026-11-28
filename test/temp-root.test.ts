import { describe, expect, test } from 'bun:test';
import { access, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const exists = (target: string): Promise<boolean> =>
  access(target).then(
    () => true,
    () => false,
  );

const HELPER = path.resolve(import.meta.dir, 'fixtures/temp-root.ts');

/*
 * The helper decides when every other test's directories disappear, so its own contract is
 * proved directly: what it creates, where, for how long, and what it does when something it
 * owns cannot be released. Each lifetime is checked by a later test observing what an earlier
 * one left, because the removal under test runs between tests.
 */
describe('a directory made through the helper', () => {
  const temp = temporaryRoots();
  let made = '';

  test('is created under the run scratch with the prefix it was asked for', async () => {
    made = await temp('devkit-helper-');
    expect(path.dirname(made)).toBe(os.tmpdir());
    expect(path.basename(made).startsWith('devkit-helper-')).toBeTrue();
    expect((await stat(made)).isDirectory()).toBeTrue();
    await writeFile(path.join(made, 'content'), 'x');
  });

  test('is gone after the test that made it, with what was written in it', async () => {
    expect(made).not.toBe('');
    expect(await exists(made)).toBeFalse();
  });
});

describe('a directory under a base the test names', () => {
  const temp = temporaryRoots();
  let made = '';

  test('is created there, and not under the run scratch', async () => {
    const base = await temp('devkit-helper-base-');
    made = await temp.under(base, 'child-');
    expect(path.dirname(made)).toBe(base);
    expect(path.basename(made).startsWith('child-')).toBeTrue();
  });

  test('is removed with the rest', async () => {
    expect(await exists(made)).toBeFalse();
  });
});

describe('a directory the test made some other way', () => {
  const temp = temporaryRoots();
  let base = '';
  let adopted = '';

  test('is removed once it is adopted', async () => {
    base = await temp('devkit-helper-adopt-');
    adopted = path.join(base, 'elsewhere');
    await writeFile(`${base}.sibling`, 'x');
    temp.adopt(`${base}.sibling`);
    await Bun.write(adopted, 'x');
    temp.adopt(adopted);
    expect(await exists(`${base}.sibling`)).toBeTrue();
  });

  test('is gone afterwards', async () => {
    expect(await exists(adopted)).toBeFalse();
    expect(await exists(base)).toBeFalse();
    expect(await exists(`${base}.sibling`)).toBeFalse();
  });
});

/** What the file-lifetime block below kept, observed by the block after it. */
let kept = '';

describe('a file lifetime', () => {
  const temp = temporaryRoots({ lifetime: 'file' });

  test('keeps a directory across the tests of the block', async () => {
    kept = await temp('devkit-helper-file-');
    await writeFile(path.join(kept, 'shared'), 'x');
  });

  test('still has it in the next test', async () => {
    expect(await readFile(path.join(kept, 'shared'), 'utf8')).toBe('x');
  });
});

describe('after a file lifetime', () => {
  test('the directory it kept is gone', async () => {
    expect(kept).not.toBe('');
    expect(await exists(kept)).toBeFalse();
  });
});

describe('a removal that needs work done first', () => {
  test('runs for each directory while it still exists, and removes both although one refused', async () => {
    const released: string[] = [];
    const temp = temporaryRoots({
      beforeRemoval: async (root) => {
        /* The directory is still there while the work runs. */
        expect(await exists(root)).toBeTrue();
        released.push(root);
        if (path.basename(root).startsWith('devkit-helper-refuses-'))
          throw new Error('the work could not be done');
      },
    });
    const first = await temp('devkit-helper-before-');
    const refusing = await temp('devkit-helper-refuses-');

    await expect(temp.removeAll()).rejects.toThrow('temporary root cleanup failed');

    expect(released.sort()).toEqual([first, refusing].sort());
    expect(await exists(first)).toBeFalse();
    expect(await exists(refusing)).toBeFalse();
  });
});

describe('a failed directory removal', () => {
  const fixture = temporaryRoots();

  test.each([false, true])(
    'attempts the other root and retains only the failed root for retry (beforeRemoval=%s)',
    async (withBeforeRemoval) => {
      const base = await fixture('devkit-helper-rm-failure-');
      const outcome = await runProcess(
        [
          process.execPath,
          '-e',
          [
            'import { spyOn } from "bun:test";',
            'import * as files from "node:fs/promises";',
            'import path from "node:path";',
            `import { temporaryRoots } from ${JSON.stringify(HELPER)};`,
            'const released = [];',
            `const withBeforeRemoval = ${withBeforeRemoval};`,
            'const temp = temporaryRoots({ outsideRunner: "caller-owns",',
            '  ...(withBeforeRemoval ? { beforeRemoval: async root => { released.push(root); } } : {}) });',
            `const other = await temp.under(${JSON.stringify(base)}, "other-");`,
            `const failed = await temp.under(${JSON.stringify(base)}, "failed-");`,
            'await files.writeFile(path.join(other, "content"), "other");',
            'await files.writeFile(path.join(failed, "content"), "retained");',
            'const realRemove = files.rm;',
            'const failure = new Error("owned rm refusal");',
            'const attempted = [];',
            'let refuse = true;',
            'const removal = spyOn(files, "rm").mockImplementation(async (target, options) => {',
            '  attempted.push(target);',
            '  if (target === failed && refuse) { refuse = false; throw failure; }',
            '  return realRemove(target, options);',
            '});',
            'const exists = target => files.access(target).then(() => true, () => false);',
            'const label = target => target === failed ? "failed" : "other";',
            'try {',
            '  let rejected = false;',
            '  try { await temp.removeAll(); } catch (error) {',
            '    rejected = error instanceof AggregateError && error.message === "temporary root cleanup failed"',
            '      && error.errors.length === 1 && error.errors[0] === failure;',
            '  }',
            '  const first = { rejected, attempted: attempted.map(label),',
            '    otherExists: await exists(other),',
            '    failedContent: await files.readFile(path.join(failed, "content"), "utf8") };',
            '  await temp.removeAll();',
            '  await temp.removeAll();',
            '  console.log(JSON.stringify({ first, attempted: attempted.map(label),',
            '    released: released.map(label), otherExists: await exists(other), failedExists: await exists(failed) }));',
            '} finally { removal.mockRestore(); await temp.removeAll(); }',
          ].join('\n'),
        ],
        base,
      );
      expect(outcome.exitCode).toBe(0);
      expect(outcome.stderr).toBe('');
      expect(JSON.parse(outcome.stdout)).toEqual({
        first: {
          rejected: true,
          attempted: ['failed', 'other'],
          otherExists: false,
          failedContent: 'retained',
        },
        attempted: ['failed', 'other', 'failed'],
        released: withBeforeRemoval ? ['failed', 'other', 'failed'] : [],
        otherExists: false,
        failedExists: false,
      });
    },
  );
});

/*
 * A module that also runs under a plain `bun` has no runner to hook into. By default that is an
 * error, because a hook that silently does not exist is a leak; the module that says it owns
 * the lifetime itself gets a helper that registers nothing and removes on request.
 */
describe('outside a test runner', () => {
  const run = async (options: string) =>
    runProcess(
      [
        process.execPath,
        '-e',
        [
          `import { temporaryRoots } from ${JSON.stringify(HELPER)};`,
          'import { access } from "node:fs/promises";',
          `const temp = temporaryRoots(${options});`,
          'const made = await temp("devkit-helper-plain-");',
          'const before = await access(made).then(() => true, () => false);',
          'await temp.removeAll();',
          'const after = await access(made).then(() => true, () => false);',
          'console.log(JSON.stringify({ before, after }));',
        ].join('\n'),
      ],
      os.tmpdir(),
    );

  test('is refused unless the caller says it owns the lifetime', async () => {
    const outcome = await run('');
    expect(outcome.exitCode).not.toBe(0);
    expect(outcome.stderr).toContain('outside of the test runner');
  });

  test('registers nothing for a caller that owns it, and removes when asked', async () => {
    const outcome = await run("{ outsideRunner: 'caller-owns' }");
    expect(outcome.stderr).toBe('');
    expect(JSON.parse(outcome.stdout)).toEqual({ before: true, after: false });
  });
});
