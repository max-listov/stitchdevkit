import { expect } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';

/** Both links reach completed claims through the actual installed CLI. */
export async function verifyRequirementsTraceConsumer(consumer: string): Promise<void> {
  const put = async (file: string, text: string) => {
    const target = path.join(consumer, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  };
  const json = (file: string, value: unknown) => put(file, JSON.stringify(value));
  await json('trace-index.json', {
    schemaVersion: 1,
    source: 'fixture.docx',
    sha256: '0'.repeat(64),
    blocks: [
      {
        id: 'R-001',
        text: 'A completed task keeps its claim',
        kind: 'paragraph',
        section: '1',
      },
    ],
  });
  await json('trace-pages.json', { pages: { 'R-001': 1 } });
  await json('trace-declaration.json', {
    schema: 'requirements-trace/v1',
    index: 'trace-index.json',
    pages: 'trace-pages.json',
    trace: 'claim-trace',
    specs: ['claim-specs'],
    backlogRoots: ['claim-backlog'],
  });
  await put('claim-specs/main.md', '# Requirements\n');
  const closed = (claim: string) =>
    put(
      'claim-backlog/done/closed.md',
      `---\ntitle: A completed claim\nstatus: done\nrequirements: ${claim}\n---\n`,
    );
  const run = () =>
    runProcess(
      [
        process.execPath,
        'node_modules/.bin/devkit',
        'quality',
        'requirements-trace',
        '.',
        '--declaration',
        'trace-declaration.json',
      ],
      consumer,
    );
  for (const link of ['task', 'alsoTasks']) {
    await put(
      'claim-backlog/planned/active.md',
      `---\ntitle: An active claim\nstatus: planned\nrequirements: ${link === 'task' ? '[]' : '[R-001]'}\n---\n`,
    );
    await closed('[R-001]');
    await json('claim-trace/all.json', [
      {
        id: 'R-001',
        quote: 'A completed task keeps its claim',
        section: '1',
        page: 1,
        kind: 'requirement',
        disposition: 'covered',
        spec: 'claim-specs/main.md#requirements',
        task: link === 'task' ? 'closed.md' : 'active.md',
        alsoTasks: link === 'task' ? [] : ['closed.md'],
        check: 'Completed claim still exists',
        models: [],
        questions: [],
      },
    ]);
    const kept = await run();
    expect(kept.exitCode, kept.stderr).toBe(0);
    expect(kept.stdout).toContain('1/1 blocks traced');
    await closed('[]');
    const missing = await run();
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain('closed.md does not claim the block');
  }
}
