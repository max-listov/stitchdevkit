import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { admitRun } from '../src/run/admission.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';

const tempRoot = temporaryRoots();
async function stateRoot() {
  const root = await tempRoot('run-admission-native-');
  return root;
}
async function waitForFiles(files: string[]) {
  await until(
    async () =>
      (await Promise.all(files.map((file) => Bun.file(file).exists()))).every(Boolean),
    5000,
    `native-admission-fixture-not-ready: ${files.join(', ')}`,
  );
}

test('concurrent native callers share one count and an abruptly killed run gives its slot back', async () => {
  const root = await stateRoot();
  const moduleFile = path.resolve(import.meta.dir, '../src/run/admission.ts');
  const fixture = path.join(root, 'caller.ts');
  await writeFile(
    fixture,
    `
    import { writeFile } from 'node:fs/promises';
    import { admitRun } from ${JSON.stringify(moduleFile)};
    const [root, id] = Bun.argv.slice(2);
    try {
      const result = await admitRun({stateRoot: root, concurrentRuns: 2, label: id});
      await writeFile(root + '/result-' + id + '.json', JSON.stringify({status:result.status, pid:process.pid, admissionId:result.admissionId}));
      if (result.status === 'admitted') {
        const deadline = performance.now() + 10000;
        while (!(await Bun.file(root + '/release').exists())) {
          if (performance.now() > deadline) throw new Error('fixture-release-not-received');
          await Bun.sleep(10);
        }
        await result.release();
      }
    } catch (error) {
      await writeFile(root + '/result-' + id + '.json', JSON.stringify({error:String(error)}));
      process.exitCode = 1;
    }
  `,
  );
  const children = Array.from({ length: 6 }, (_, index) =>
    spawnUnderTest([process.execPath, fixture, root, String(index)], {
      stdout: 'ignore',
      stderr: 'inherit',
    }),
  );
  try {
    const files = children.map((_, index) => path.join(root, `result-${index}.json`));
    await waitForFiles(files);
    const registry = await readRunAdmissions(root);
    expect(registry.admissions).toHaveLength(2);
    const [victim] = registry.admissions;
    if (!victim) throw new Error('native-admission-victim-missing');
    const victimChild = children.find((child) => child.pid === victim.pid);
    if (!victimChild) throw new Error('native-admission-child-missing');
    const texts = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    expect(texts.filter((text) => text.includes('"status":"admitted"'))).toHaveLength(2);
    expect(texts.filter((text) => text.includes('"status":"refused"'))).toHaveLength(4);
    victimChild.kill('SIGKILL');
    await victimChild.exited;
    const replacement = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'after-crash',
    });
    expect(replacement.status).toBe('admitted');
    expect(
      (await readRunAdmissions(root)).admissions.map((entry) => entry.pid),
    ).not.toContain(victim.pid);
    if (replacement.status === 'admitted') await replacement.release();
    await writeFile(path.join(root, 'release'), '');
    await Promise.all(children.map((child) => child.exited));
    expect((await readRunAdmissions(root)).admissions).toEqual([]);
    expect(() => process.kill(process.pid, 0)).not.toThrow();
  } finally {
    await Promise.all(children.map((child) => stopProcessGroup(child)));
    await Promise.all(children.map((child) => child.exited));
  }
}, 15000);

test('a crashed registry-lock holder frees the lock with its process, and no age or file judgement is involved', async () => {
  const root = await stateRoot();
  await mkdir(path.join(root, 'locks'));
  const ready = path.join(root, 'ready');
  const script = `
    import { withNodeStateLock } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/node/state-lock.ts'))};
    import { writeFile } from 'node:fs/promises';
    await withNodeStateLock({ stateRoot: ${JSON.stringify(root)}, name: 'run-admissions' }, async () => {
      await writeFile(${JSON.stringify(ready)}, 'ready');
      await Bun.sleep(10000);
    });
  `;
  const child = spawnUnderTest([process.execPath, '--eval', script], {
    cwd: path.resolve(import.meta.dir, '..'),
    stdout: 'ignore',
    stderr: 'inherit',
  });
  try {
    await waitForFiles([ready]);
    child.kill('SIGKILL');
    await child.exited;
    const admitted = await admitRun({
      stateRoot: root,
      concurrentRuns: 1,
      label: 'recovered',
      waitMs: 500,
    });
    expect(admitted.status).toBe('admitted');
    if (admitted.status === 'admitted') await admitted.release();
    expect((await readRunAdmissions(root)).admissions).toEqual([]);
  } finally {
    await stopProcessGroup(child);
    await child.exited;
  }
}, 15000);
