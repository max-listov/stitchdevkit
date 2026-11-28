import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const RELEASE_SOURCE = path.join(import.meta.dir, '../src');

/**
 * Where a release environment is allowed to be assembled by hand, and why.
 *
 * Both of these run before a node has bound anything, so there is nothing
 * issued for them to carry. Naming them here costs one line and makes the
 * boundary a decision rather than an omission — which is the whole difference
 * between these two and the eleven stages that had left the issued database out
 * without anybody deciding anything.
 */
const ASSEMBLED_ELSEWHERE: readonly { file: string; because: string }[] = [
  {
    file: 'contract/environment.ts',
    because: 'it is the function itself',
  },
  {
    file: 'engine/release-binding.ts',
    because: 'it is the one place that assembles the binding',
  },
  {
    file: 'deployment/plan.ts',
    because:
      'planning happens on the publisher, before any node has issued this deployment anything',
  },
  {
    file: 'runner/local-check.ts',
    because:
      'a local check is not a deployment: it builds in its own scratch state root and binds nothing',
  },
  {
    file: 'index.ts',
    because: 'a barrel re-exports the name without calling it',
  },
];

/**
 * One way to say where a release is and what it was issued.
 *
 * Thirteen places used to build that object by hand and each built a slightly
 * different one; the differences were invisible because every field the node
 * issues is optional by design, so a stage that forgot one looked exactly like
 * a stage that had none to pass. The fix is only a fix while it stays the only
 * way — a fourteenth hand-assembled environment would reintroduce the defect in
 * a file nobody thinks to check.
 */
/** Whether a source assembles a release environment itself, by calling the function that does. */
const assemblesEnvironment = (source: string): boolean =>
  /getReleaseEnvironment\s*\(/.test(source);

describe('a stage takes its environment from the binding, not from three fields', () => {
  test('nothing but the binding assembles a release environment', async () => {
    const allowed = new Set(ASSEMBLED_ELSEWHERE.map((entry) => entry.file));
    const sources = await Array.fromAsync(
      new Bun.Glob('**/*.ts').scan({ cwd: RELEASE_SOURCE, absolute: false }),
    );

    const offenders: string[] = [];
    for (const relative of sources) {
      if (allowed.has(relative)) continue;
      const text = await readFile(path.join(RELEASE_SOURCE, relative), 'utf8');
      if (assemblesEnvironment(text)) offenders.push(relative);
    }

    expect(offenders).toEqual([]);
  });

  /* The scan finds a call however it is spaced, and does not take a re-export for one. */
  test('the scan sees a call and not a re-export', () => {
    expect(assemblesEnvironment('const env = getReleaseEnvironment(layout);')).toBe(true);
    expect(assemblesEnvironment('const env = getReleaseEnvironment (layout);')).toBe(
      true,
    );
    expect(
      assemblesEnvironment("export { getReleaseEnvironment } from './environment';"),
    ).toBe(false);
    expect(assemblesEnvironment('const env = bindingEnvironment(layout);')).toBe(false);
  });

  /* The allowlist names files that exist; a stale entry silently widens it. */
  test('every exception names a real file', async () => {
    for (const entry of ASSEMBLED_ELSEWHERE) {
      expect(await Bun.file(path.join(RELEASE_SOURCE, entry.file)).exists()).toBe(true);
      expect(entry.because.length).toBeGreaterThan(20);
    }
  });
});

/**
 * The two builders that read what the node issued a deployment off the options: the binding a
 * stage runs under and the context a supervisor is told. A binding or a process context put
 * together anywhere else carries the issued database only if its author remembered it.
 */
const ISSUED_VALUES_ASSEMBLED_IN: readonly string[] = [
  'engine/release-binding.ts',
  'engine/release-process-context.ts',
];

/** Whether a source hands the node-issued database on as a field of an object it builds itself. */
const assemblesIssuedDatabase = (source: string): boolean =>
  /issuedDatabase\s*:\s*options\.nodeIssuedDatabase/.test(source);

describe('what the node issued reaches a binding and a process context from one place each', () => {
  test('nothing but the two builders hands the issued database on', async () => {
    const sources = await Array.fromAsync(
      new Bun.Glob('**/*.ts').scan({ cwd: RELEASE_SOURCE, absolute: false }),
    );
    const assembling: string[] = [];
    for (const relative of sources) {
      const text = await readFile(path.join(RELEASE_SOURCE, relative), 'utf8');
      if (assemblesIssuedDatabase(text)) assembling.push(relative);
    }
    expect(assembling.sort()).toEqual([...ISSUED_VALUES_ASSEMBLED_IN]);
  });

  /* The scan finds the field however it is spaced, and not a read of the same option. */
  test('the scan sees a hand-built field and not a read', () => {
    expect(
      assemblesIssuedDatabase('{ issuedDatabase: options.nodeIssuedDatabase }'),
    ).toBe(true);
    expect(
      assemblesIssuedDatabase('{ issuedDatabase : options.nodeIssuedDatabase }'),
    ).toBe(true);
    expect(assemblesIssuedDatabase('Object.values(options.nodeIssuedDatabase)')).toBe(
      false,
    );
    expect(assemblesIssuedDatabase('releaseProcessContextFor(options)')).toBe(false);
  });
});
