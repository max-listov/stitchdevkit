import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import {
  TASK_WAITING_ON_CONFORMANCE,
  TaskWaitingOnResultSchema,
} from 'stitchdevkit/quality/backlog/browser';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
test('browser public waiting-on parser runs the complete corpus without Bun or Node', async () => {
  const root = await tempRoot('waiting-browser-');
  const output = path.join(root, 'browser.js');
  await requireProcess(
    [
      'bun',
      'build',
      fileURLToPath(import.meta.resolve('stitchdevkit/quality/backlog/browser')),
      '--target=browser',
      '--format=cjs',
      '--outfile',
      output,
    ],
    root,
  );
  const bytes = await readFile(output, 'utf8');
  expect(bytes).not.toMatch(/(?:require\(|from\s*)["'](?:node:|bun["'])/);
  const exported = {};
  const context = createContext({ exports: exported, module: { exports: exported } });
  expect(
    runInContext('[typeof Bun, typeof process, typeof require].join(",")', context),
  ).toBe('undefined,undefined,undefined');
  expect(() => runInContext('Bun.YAML.parse("a: 1")', context)).toThrow();
  runInContext(bytes, context, { timeout: 5000 });
  for (const item of TASK_WAITING_ON_CONFORMANCE) {
    const json: unknown = runInContext(
      `JSON.stringify(module.exports.readTaskWaitingOn(${JSON.stringify(item.frontmatter)}))`,
      context,
      { timeout: 1000 },
    );
    if (typeof json !== 'string') throw new Error('Expected serializable result');
    const result = TaskWaitingOnResultSchema.parse(JSON.parse(json));
    expect({
      status: result.status,
      accepted: result.accepted,
      rejectedIndices: result.rejected.map((entry) => entry.index),
      errorReasons: result.errors.map((issue) => issue.reason),
    }).toEqual(item.expected);
  }
});
