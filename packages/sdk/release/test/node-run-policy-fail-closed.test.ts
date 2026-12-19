import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeQueue, readNodeRunProgress } from 'stitchdevkit/release/run-observation';
import { runProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  NODE_RUN_ENVELOPE_FILE,
  nodeRunAdmission,
  nodeRunEnvelope,
  readNodeRunPolicy,
  resolveNodeQueueState,
} from '../src/node/run-policy.ts';
import { NODE_RUN_QUEUE_POLICY_FILE } from '../src/node/run-queue-policy.ts';
import { readRunAdmissions } from '../src/run/admission.ts';

const tempRoot = temporaryRoots();
const MINIMAL_ENVELOPE = {
  schema: 'node-run-envelope/v2',
  policy: {
    budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 128 },
    concurrentRuns: 1,
  },
};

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

test('only absence means no policy; malformed profile and profile IO refuse with file path and field when stateRoot is needed', async () => {
  const { root, profileFile } = await fixture();
  expect(await nodeRunEnvelope(path.join(root, 'absent.json'))).toBeNull();
  expect(await nodeRunEnvelope(profileFile)).toBeNull();

  const envelopeFile = path.join(root, NODE_RUN_ENVELOPE_FILE);
  await writeFile(envelopeFile, JSON.stringify(MINIMAL_ENVELOPE));

  const invalidProfiles: readonly (readonly [string, string])[] = [
    ['{invalid', 'is not valid JSON'],
    ['{"schema":"invalid"}', 'schema:'],
    [JSON.stringify({ schema: 'host-apps-profile/v1' }), 'stateRoot:'],
    [
      JSON.stringify({ schema: 'host-apps-profile/v1', stateRoot: 'relative/state' }),
      'stateRoot:',
    ],
  ];
  for (const [value, expectedDetail] of invalidProfiles) {
    await writeFile(profileFile, value);
    await expect(nodeRunEnvelope(profileFile)).rejects.toThrow(
      `run-envelope-unreadable: node profile ${profileFile}`,
    );
    await expect(nodeRunEnvelope(profileFile)).rejects.toThrow(expectedDetail);
    await expect(nodeRunAdmission({ label: 'refused', profileFile })).rejects.toThrow(
      `run-envelope-unreadable: node profile ${profileFile}`,
    );
  }

  await rm(profileFile);
  await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(
    `node profile ${profileFile} is missing`,
  );

  await mkdir(profileFile);
  await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(
    `run-envelope-unreadable: node profile ${profileFile} IO failed`,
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
  await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(file);
  await expect(nodeRunAdmission({ label: 'refused', profileFile })).rejects.toThrow(
    'run-envelope-unreadable: node policy IO failed',
  );
  expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
});

for (const source of ['profile', 'policy'])
  test(`EACCES on the ${source} remains a refusal with its native cause`, async () => {
    const { root, profileFile } = await fixture();
    const envelopeFile = path.join(root, NODE_RUN_ENVELOPE_FILE);
    if (source === 'profile') {
      await writeFile(envelopeFile, JSON.stringify(MINIMAL_ENVELOPE));
    }
    const target = source === 'profile' ? profileFile : envelopeFile;
    // Fault injection is local to a subprocess, including under parallel test workers.
    const script = `
      import { mock } from 'bun:test';
      const denied = () => Object.assign(new Error('denied'), {code:'EACCES'});
      const original = await import('node:fs/promises');
      const read = original.readFile;
      mock.module('node:fs/promises', () => ({...original, readFile: async (file, ...args) => {
        if (String(file) === ${JSON.stringify(target)}) throw denied();
        return read(file, ...args);
      }}));
      // The policy is read synchronously, the profile asynchronously: both readers are denied.
      const originalSync = await import('node:fs');
      const readSync = originalSync.readFileSync;
      mock.module('node:fs', () => ({...originalSync, readFileSync: (file, ...args) => {
        if (String(file) === ${JSON.stringify(target)}) throw denied();
        return readSync(file, ...args);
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
    expect(result.stdout).toContain(target);
    expect(result.stdout).toContain('EACCES');
  });

test('forward-compatible profile read tolerates unknown keys and future surfaceUpdateSource.kind across run-policy, queue and progress', async () => {
  const { root, profile, profileFile, stateRoot } = await fixture();
  await mkdir(stateRoot, { recursive: true });
  await writeFile(
    profileFile,
    JSON.stringify({
      ...profile,
      futureSection: { enabled: true, nested: ['x'] },
      surfaceUpdateSource: {
        kind: 'future-oci-registry',
        registry: 'https://registry.example.invalid/devkit',
      },
    }),
  );
  await writeFile(
    path.join(root, NODE_RUN_ENVELOPE_FILE),
    JSON.stringify(MINIMAL_ENVELOPE),
  );

  const policy = await readNodeRunPolicy(profileFile);
  expect(policy).not.toBeNull();
  expect(policy?.stateRoot).toBe(stateRoot);

  const queueState = await resolveNodeQueueState(profileFile);
  expect(queueState).toMatchObject({ mode: 'envelope', stateRoot, concurrentRuns: 1 });

  const queue = await readNodeQueue({ profileFile });
  expect(queue.status).toBe('ok');

  const progress = await readNodeRunProgress({ profileFile });
  expect(progress.status).toBe('ok');
});

test('explicit policy.admissionRoot skips reading apps-profile.json even when unrelated profile sections are unreadable or missing', async () => {
  const root = await tempRoot('node-run-policy-admission-root-');
  const profileFile = path.join(root, 'apps-profile.json');
  const admissionRoot = path.join(root, 'run-admissions');
  await mkdir(admissionRoot, { recursive: true });
  await writeFile(
    path.join(root, NODE_RUN_ENVELOPE_FILE),
    JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        ...MINIMAL_ENVELOPE.policy,
        admissionRoot,
      },
    }),
  );

  /* Profile absent: explicit admissionRoot suffices. */
  expect(await readNodeRunPolicy(profileFile)).toMatchObject({
    stateRoot: admissionRoot,
  });
  expect((await readNodeQueue({ profileFile })).status).toBe('ok');
  expect((await readNodeRunProgress({ profileFile })).status).toBe('ok');

  /* Profile with arbitrary future or corrupt unrelated sections: still untouched. */
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      surfaceUpdateSource: { kind: 'unknown-future-kind' },
      unrelatedBroken: 12345,
    }),
  );
  expect(await readNodeRunPolicy(profileFile)).toMatchObject({
    stateRoot: admissionRoot,
  });
  expect((await readNodeQueue({ profileFile })).status).toBe('ok');
  expect((await readNodeRunProgress({ profileFile })).status).toBe('ok');
});

test('queue-only node without run-envelope.json resolves run-queue-policy.json cleanly despite future profile fields', async () => {
  const { root, profile, profileFile, stateRoot } = await fixture();
  const explicitQueueRoot = path.join(root, 'queue-state');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(explicitQueueRoot, { recursive: true });
  await writeFile(
    profileFile,
    JSON.stringify({
      ...profile,
      futureKey: 'future-value',
      surfaceUpdateSource: { kind: 'future-signed-feed', url: 'https://example.invalid' },
    }),
  );

  /* 1. run-queue-policy.json with explicit stateRoot (macOS pattern). */
  const queuePolicyFile = path.join(root, NODE_RUN_QUEUE_POLICY_FILE);
  await writeFile(
    queuePolicyFile,
    JSON.stringify({
      schema: 'node-run-queue/v1',
      concurrentRuns: 1,
      stateRoot: explicitQueueRoot,
    }),
  );
  expect(await readNodeRunPolicy(profileFile)).toBeNull();
  expect(await resolveNodeQueueState(profileFile)).toMatchObject({
    mode: 'queue-only',
    stateRoot: explicitQueueRoot,
    concurrentRuns: 1,
  });
  expect((await readNodeQueue({ profileFile })).status).toBe('ok');
  expect((await readNodeRunProgress({ profileFile })).status).toBe('ok');

  /* 2. run-queue-policy.json omitting stateRoot still reads stateRoot tolerantly from profile.json. */
  await writeFile(
    queuePolicyFile,
    JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns: 2 }),
  );
  expect(await resolveNodeQueueState(profileFile)).toMatchObject({
    mode: 'queue-only',
    stateRoot,
    concurrentRuns: 2,
  });
  expect((await readNodeQueue({ profileFile })).status).toBe('ok');
  expect((await readNodeRunProgress({ profileFile })).status).toBe('ok');
});

test('readNodeQueue and readNodeRunProgress surface file path and failing field in policy-unreadable detail', async () => {
  const { root, profileFile } = await fixture();
  const envelopeFile = path.join(root, NODE_RUN_ENVELOPE_FILE);

  /* Broken JSON in run-envelope.json. */
  await writeFile(envelopeFile, '{broken');
  const badEnvelopeQueue = await readNodeQueue({ profileFile });
  expect(badEnvelopeQueue).toMatchObject({
    status: 'unavailable',
    reason: 'policy-unreadable',
  });
  if (badEnvelopeQueue.status === 'unavailable') {
    expect(badEnvelopeQueue.detail).toContain(envelopeFile);
    expect(badEnvelopeQueue.detail).toContain('not valid JSON');
  }
  const badEnvelopeProgress = await readNodeRunProgress({ profileFile });
  expect(badEnvelopeProgress).toMatchObject({
    status: 'unavailable',
    reason: 'policy-unreadable',
  });
  if (badEnvelopeProgress.status === 'unavailable') {
    expect(badEnvelopeProgress.detail).toContain(envelopeFile);
    expect(badEnvelopeProgress.detail).toContain('not valid JSON');
  }

  /* Valid run-envelope.json without admissionRoot + invalid stateRoot in apps-profile.json. */
  await writeFile(envelopeFile, JSON.stringify(MINIMAL_ENVELOPE));
  await writeFile(
    profileFile,
    JSON.stringify({ schema: 'host-apps-profile/v1', stateRoot: 'not-absolute' }),
  );
  const badStateQueue = await readNodeQueue({ profileFile });
  expect(badStateQueue).toMatchObject({
    status: 'unavailable',
    reason: 'policy-unreadable',
  });
  if (badStateQueue.status === 'unavailable') {
    expect(badStateQueue.detail).toContain(profileFile);
    expect(badStateQueue.detail).toContain('stateRoot');
  }
  const badStateProgress = await readNodeRunProgress({ profileFile });
  expect(badStateProgress).toMatchObject({
    status: 'unavailable',
    reason: 'policy-unreadable',
  });
  if (badStateProgress.status === 'unavailable') {
    expect(badStateProgress.detail).toContain(profileFile);
    expect(badStateProgress.detail).toContain('stateRoot');
  }

  /* Corrupt run-queue-policy.json without run-envelope.json. */
  await rm(envelopeFile);
  const queuePolicyFile = path.join(root, NODE_RUN_QUEUE_POLICY_FILE);
  await writeFile(queuePolicyFile, '{broken');
  const badQueuePolicy = await readNodeQueue({ profileFile });
  expect(badQueuePolicy).toMatchObject({
    status: 'unavailable',
    reason: 'policy-unreadable',
  });
  if (badQueuePolicy.status === 'unavailable') {
    expect(badQueuePolicy.detail).toContain(queuePolicyFile);
    expect(badQueuePolicy.detail).toContain('not valid JSON');
  }

  /* Valid run-queue-policy.json without stateRoot + invalid stateRoot in sibling profile.json. */
  await writeFile(
    queuePolicyFile,
    JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns: 1 }),
  );
  const badFallbackState = await readNodeQueue({ profileFile });
  expect(badFallbackState).toMatchObject({
    status: 'unavailable',
    reason: 'policy-unreadable',
  });
  if (badFallbackState.status === 'unavailable') {
    expect(badFallbackState.detail).toContain(profileFile);
    expect(badFallbackState.detail).toContain('stateRoot');
  }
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
