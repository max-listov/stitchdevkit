import { expect, test } from 'bun:test';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeQueue, readNodeRunProgress } from 'stitchdevkit/release/run-observation';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  nodeRunAdmission,
  nodeRunEnvelope,
  readNodeRunPolicy,
  resolveNodeQueueState,
} from '../src/node/run-policy.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import { baseProfile } from './fixtures/node-profile-file.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();
const BUDGETED = {
  'run-budget': { memoryMb: 512, cpuPercent: 50, scratchMb: 128 },
  places: 1,
};

async function fixture() {
  const root = await tempRoot('node-run-policy-refusal-');
  const profileFile = path.join(root, 'profile.json');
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

  await writeNodeSettings(root, BUDGETED);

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
      `run-node-profile-unreadable: node profile ${profileFile}`,
    );
    await expect(nodeRunEnvelope(profileFile)).rejects.toThrow(expectedDetail);
    await expect(nodeRunAdmission({ label: 'refused', profileFile })).rejects.toThrow(
      `run-node-profile-unreadable: node profile ${profileFile}`,
    );
  }

  await rm(profileFile);
  await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(
    `node profile ${profileFile} is missing`,
  );

  await mkdir(profileFile);
  await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(
    `run-node-profile-unreadable: node profile ${profileFile} IO failed`,
  );
});

test('settings nobody can read are a refusal, never «no policy»', async () => {
  const { root, profileFile, stateRoot } = await fixture();
  const file = await writeNodeSettings(root, BUDGETED);
  expect(await readNodeRunPolicy(profileFile)).toMatchObject({
    policy: { budget: BUDGETED['run-budget'], concurrentRuns: 1 },
  });
  await rm(file);
  await mkdir(file);
  await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(
    `node-settings-unreadable: ${file}`,
  );
  await expect(nodeRunAdmission({ label: 'refused', profileFile })).rejects.toThrow(
    'node-settings-unreadable',
  );
  expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
});

for (const source of ['profile', 'settings'])
  test(`${source} an account may not read are a refusal with the native cause`, async () => {
    const root = await tempRoot.shortRoot('node-run-policy-denied-');
    await chmod(root, 0o755);
    const profileFile = path.join(root, 'profile.json');
    await writeFile(profileFile, JSON.stringify(baseProfile));
    const settingsFile = await writeNodeSettings(root, BUDGETED);
    const target = source === 'profile' ? profileFile : settingsFile;
    await chmod(target, 0);
    const answer = await runUnprivileged(`
      import { readNodeRunPolicy } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/node/run-policy.ts'))};
      const answer = await readNodeRunPolicy(${JSON.stringify(profileFile)}).then(
        () => 'read',
        (error) => error.message,
      );
      console.log(JSON.stringify(answer));
    `);
    expect(answer).toContain(`node-${source}-unreadable:`);
    expect(answer).toContain(target);
    expect(answer).toContain('EACCES');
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
  await writeNodeSettings(root, BUDGETED);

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

test('an explicit queue-folder skips reading profile.json even when unrelated profile sections are unreadable or missing', async () => {
  const root = await tempRoot('node-run-policy-admission-root-');
  const profileFile = path.join(root, 'profile.json');
  const admissionRoot = path.join(root, 'run-admissions');
  await mkdir(admissionRoot, { recursive: true });
  await writeNodeSettings(root, { ...BUDGETED, 'queue-folder': admissionRoot });

  /* Profile absent: an explicit queue folder suffices. */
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

test('a node with places and no budget resolves its queue despite future profile fields', async () => {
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

  /* 1. The queue lies where its folder is named. */
  await writeNodeSettings(root, { places: 1, 'queue-folder': explicitQueueRoot });
  expect(await readNodeRunPolicy(profileFile)).toBeNull();
  expect(await resolveNodeQueueState(profileFile)).toMatchObject({
    mode: 'queue-only',
    stateRoot: explicitQueueRoot,
    concurrentRuns: 1,
  });
  expect((await readNodeQueue({ profileFile })).status).toBe('ok');
  expect((await readNodeRunProgress({ profileFile })).status).toBe('ok');

  /* 2. Without a named folder it lies in the state root of the profile, read tolerantly. */
  await writeNodeSettings(root, { places: 2, 'queue-folder': undefined });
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
  const settingsFile = path.join(root, NODE_SETTINGS_FILE);

  /* Settings that are not JSON. */
  await writeFile(settingsFile, '{broken');
  const badEnvelopeQueue = await readNodeQueue({ profileFile });
  expect(badEnvelopeQueue).toMatchObject({
    status: 'unavailable',
    reason: 'policy-unreadable',
  });
  if (badEnvelopeQueue.status === 'unavailable') {
    expect(badEnvelopeQueue.detail).toContain(settingsFile);
    expect(badEnvelopeQueue.detail).toContain('JSON');
  }
  const badEnvelopeProgress = await readNodeRunProgress({ profileFile });
  expect(badEnvelopeProgress).toMatchObject({
    status: 'unavailable',
    reason: 'policy-unreadable',
  });
  if (badEnvelopeProgress.status === 'unavailable') {
    expect(badEnvelopeProgress.detail).toContain(settingsFile);
    expect(badEnvelopeProgress.detail).toContain('JSON');
  }

  await rm(settingsFile);

  /* A budget without a queue folder, and a profile whose stateRoot is invalid. */
  await writeNodeSettings(root, BUDGETED);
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

  /* The same of a queue without a budget. */
  await writeNodeSettings(root, { places: 1, 'run-budget': undefined });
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
  await writeNodeSettings(root, BUDGETED);
  const controller = new AbortController();
  const reason = new Error('cancelled node launch');
  controller.abort(reason);
  await expect(
    nodeRunAdmission({ label: 'refused', profileFile, signal: controller.signal }),
  ).rejects.toBe(reason);
  expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
});
