import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  NODE_RUN_ENVELOPE_FILE,
  nodeRunAdmission,
  nodeRunEnvelope,
  readNodeRunPolicy,
} from '../src/node/run-policy.ts';
import { readRunAdmissions } from '../src/run/admission.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('node-run-policy-refusal-');
  const profileFile = path.join(root, 'apps-profile.json');
  const stateRoot = path.join(root, 'state');
  const profile = {
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: 'node-example',
    environment: 'production',
    stateRoot,
  };
  await writeFile(profileFile, JSON.stringify(profile));
  return { root, profile, profileFile, stateRoot };
}

test('only absence means no policy; malformed profile and profile IO refuse by name', async () => {
  const { root, profileFile } = await fixture();
  expect(await nodeRunEnvelope(path.join(root, 'absent.json'))).toBeNull();
  expect(await nodeRunEnvelope(profileFile)).toBeNull();
  for (const value of ['{invalid', '{"schema":"invalid"}']) {
    await writeFile(profileFile, value);
    await expect(nodeRunEnvelope(profileFile)).rejects.toThrow(
      'run-envelope-unreadable: node profile',
    );
    await expect(nodeRunAdmission({ label: 'refused', profileFile })).rejects.toThrow(
      'run-envelope-unreadable: node profile',
    );
  }
  await rm(profileFile);
  await mkdir(profileFile);
  await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(
    'run-envelope-unreadable: node profile',
  );
});

test('an unreadable policy file is a refusal, never «no policy»', async () => {
  const { root, profileFile, stateRoot } = await fixture();
  const policy = {
    budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 128 },
    concurrentRuns: 1,
  };
  const file = path.join(root, NODE_RUN_ENVELOPE_FILE);
  await writeFile(file, JSON.stringify({ schema: 'node-run-envelope/v2', policy }));
  expect(await readNodeRunPolicy(profileFile)).toMatchObject({ policy });
  await rm(file);
  await mkdir(file);
  await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(
    'run-envelope-unreadable: node policy IO failed',
  );
  await expect(nodeRunAdmission({ label: 'refused', profileFile })).rejects.toThrow(
    'run-envelope-unreadable: node policy IO failed',
  );
  expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
});

for (const source of ['profile', 'policy'])
  test(`EACCES on the ${source} remains a refusal with its native cause`, async () => {
    const { root, profileFile } = await fixture();
    const target =
      source === 'profile' ? profileFile : path.join(root, NODE_RUN_ENVELOPE_FILE);
    // Fault injection is local to a subprocess, including under parallel test workers.
    const script = `
      import { mock } from 'bun:test';
      const original = await import('node:fs/promises');
      const read = original.readFile;
      mock.module('node:fs/promises', () => ({...original, readFile: async (file, ...args) => {
        if (String(file) === ${JSON.stringify(target)}) throw Object.assign(new Error('denied'), {code:'EACCES'});
        return read(file, ...args);
      }}));
      const { readNodeRunPolicy } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../src/node/run-policy.ts'))});
      try { await readNodeRunPolicy(${JSON.stringify(profileFile)}); process.exitCode = 3; }
      catch (error) { console.log(error.message); console.log(error.cause?.code); }
    `;
    const result = runProcessSync(
      [process.execPath, '--eval', script],
      path.resolve(import.meta.dir, '..'),
      { timeoutMs: 5000, maxOutputBytes: 32 * 1024 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('run-envelope-unreadable:');
    expect(result.stdout).toContain('EACCES');
  });

test('node convenience propagates cancellation before registering any slot', async () => {
  const { root, profileFile, stateRoot } = await fixture();
  await writeFile(
    path.join(root, NODE_RUN_ENVELOPE_FILE),
    JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 128 },
        concurrentRuns: 1,
      },
    }),
  );
  const controller = new AbortController();
  const reason = new Error('cancelled node launch');
  controller.abort(reason);
  await expect(
    nodeRunAdmission({ label: 'refused', profileFile, signal: controller.signal }),
  ).rejects.toBe(reason);
  expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
});
