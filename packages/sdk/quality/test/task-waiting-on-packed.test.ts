import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { packDevkitArtifact } from '../../test/fixtures/packed-devkit.ts';

const tempRoot = temporaryRoots();
test('installed archive exposes the corpus and rejects invalid waits through its public writer and CLI', async () => {
  const root = await tempRoot('waiting-packed-');
  const output = path.join(root, 'artifacts');
  const consumer = path.join(root, 'consumer');
  await mkdir(output);
  await mkdir(consumer);
  const artifact = await packDevkitArtifact(output);
  await writeFile(
    path.join(consumer, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: { stitchdevkit: `file:${artifact.archivePath}` },
    }),
  );
  const installed = await runProcess(
    ['bun', 'install', '--ignore-scripts', '--prefer-offline'],
    consumer,
    { timeoutMs: 45_000 },
  );
  expect(installed.exitCode, installed.stderr).toBe(0);
  await writeFile(
    path.join(consumer, 'verify.ts'),
    `
import {strict as assert} from 'node:assert';
import {readTaskWaitingOn,TaskWaitingOnResultSchema} from 'stitchdevkit/quality/backlog/browser';
import {TASK_WAITING_ON_CONFORMANCE} from 'stitchdevkit/quality/backlog/browser';
import {stampDocument,appendParticipant} from 'stitchdevkit/quality/backlog';
for(const item of TASK_WAITING_ON_CONFORMANCE){
 const result=TaskWaitingOnResultSchema.parse(readTaskWaitingOn(item.frontmatter));
 assert.deepEqual({status:result.status,accepted:result.accepted,rejectedIndices:result.rejected.map(entry=>entry.index),errorReasons:result.errors.map(issue=>issue.reason)},item.expected,item.name);
}
for(const action of [()=>stampDocument({file:'task.md'}),()=>appendParticipant({file:'task.md',policy:'public-source',fields:{role:'edited',harness:'Codex Desktop',model:'test-model'}})]){
 await assert.rejects(action,/waiting-on-invalid-entry/);
}
console.log('packed-waiting-on-ok',TASK_WAITING_ON_CONFORMANCE.length);
`,
  );
  const invalid =
    '---\ntitle: Review result\ndescription: Nobody has read the result\nstatus: planned\ncreated: 2026-11-05 12:00 +07:00\nupdated: 2026-11-05 12:00 +07:00\nparticipants:\n  - role: authored\n    harness: Harness\n    model: Model\n    at: 2026-11-05 12:00 +07:00\ncategory: ops\npriority: normal\nwaiting-on: [{who: release, what: Review result}]\n---\n';
  await writeFile(path.join(consumer, 'task.md'), invalid);
  const probe = await runProcess(['bun', 'verify.ts'], consumer, { timeoutMs: 10_000 });
  expect(probe.exitCode, probe.stderr).toBe(0);
  expect(probe.stdout).toContain('packed-waiting-on-ok');
  expect(await readFile(path.join(consumer, 'task.md'), 'utf8')).toBe(invalid);
  const relative = 'docs/backlog/planned/2026-11-05-review.md';
  const file = path.join(consumer, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, invalid);
  const refused = await runProcess(
    ['bun', 'node_modules/.bin/devkit', 'quality', 'backlog', '.', '--write'],
    consumer,
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.stdout).toContain('waiting-on-invalid-entry');
  expect(await readFile(file, 'utf8')).toBe(invalid);
  await writeFile(file, invalid.replace('who: release', 'who: owner'));
  const accepted = await runProcess(
    ['bun', 'node_modules/.bin/devkit', 'quality', 'backlog', '.'],
    consumer,
  );
  expect(accepted.exitCode, accepted.stdout + accepted.stderr).toBe(0);
}, 60_000);
