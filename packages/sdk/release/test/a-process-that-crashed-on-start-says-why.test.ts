import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { errorLogTail } from '../src/adapters/process-binding-assertions.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

async function contextWithErrorLog(
  content: string | null,
): Promise<ReleaseProcessContext> {
  const fixture = await createReleaseFixture();
  const stateRoot = await tempRoot('crashed-on-start-');
  const declared = fixture.project.processes[0];
  if (!declared) throw new Error('the fixture declares no process');
  if (content !== null) {
    const file = path.join(stateRoot, declared.logs.error);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return {
    project: fixture.project,
    sha: fixture.sha,
    releaseRoot: fixture.runtimeRoot,
    stateRoot,
    currentLink: path.join(fixture.runtimeRoot, 'current'),
  };
}

test('the refusal of a crashed process carries the end of its error log', async () => {
  const crash =
    'TypeError: require() async module "/srv/app/server.ts" is unsupported. use "await import()" instead.';
  const context = await contextWithErrorLog(`${'noise\n'.repeat(2_000)}${crash}\n`);
  const name = context.project.processes[0]?.name ?? '';
  const tail = await errorLogTail(context, name);
  expect(tail?.split('\n').at(-1)).toBe(crash);
  expect(tail?.split('\n')).toHaveLength(8);
});

test('a process with no error log, or an empty one, adds nothing to the refusal', async () => {
  for (const content of [null, '\n\n']) {
    const context = await contextWithErrorLog(content);
    expect(
      await errorLogTail(context, context.project.processes[0]?.name ?? ''),
    ).toBeNull();
  }
});
