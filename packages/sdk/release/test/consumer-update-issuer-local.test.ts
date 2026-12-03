import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { issueConsumerUpdateAdmission } from '../src/consumer-update/issuer.ts';
import { readConsumerUpdateIssuance } from '../src/consumer-update/issuer-state.ts';
import { assertConsumerUpdateCachedAdmission } from '../src/consumer-update/issuer-verification.ts';
import { NodeZoneRefusal, OuterNodeCallRefusal } from '../src/node/zone.ts';
import { consumerUpdateIssuerFixture } from './consumer-update-issuer-fixture.ts';

test('self caller reads fresh local proof twice and reuses identical signed admission on retry', async () => {
  const f = await consumerUpdateIssuerFixture();
  f.setIdentity(f.input.caller);
  const first = await issueConsumerUpdateAdmission(f.input);
  const retried = await issueConsumerUpdateAdmission(f.input);
  expect(retried).toEqual(first);
  expect(first.exactProof).toEqual(f.proof);
  expect(f.calls).toHaveLength(0);
  expect(f.localReads()).toBe(3);
  expect(f.identityReads()).toBe(3);
  expect(f.targets()).toBe(1);
});

test('remote caller uses fixed Wire reads exclusively, even when the peer read fails', async () => {
  const f = await consumerUpdateIssuerFixture();
  await issueConsumerUpdateAdmission(f.input);
  expect(f.calls).toHaveLength(2);
  expect(f.localReads()).toBe(0);
  f.input.client.call = async () => {
    throw new Error('peer-status-unavailable');
  };
  await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow(
    'peer-status-unavailable',
  );
  expect(f.localReads()).toBe(0);
});

test('an issuer on an outer node calls no caller on another node, and a machine without a zone does not either', async () => {
  const outer = await consumerUpdateIssuerFixture();
  const refused = await issueConsumerUpdateAdmission({
    ...outer.input,
    readZone: async () => ({ zone: 'outer', file: '/fixture/etc/stitch/zone' }),
  }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(OuterNodeCallRefusal);
  expect(String(refused)).toContain(
    'consumer-update-issuer-outer-node-refused: /fixture/etc/stitch/zone says outer',
  );
  expect(outer.calls).toHaveLength(0);
  expect(outer.localReads()).toBe(0);

  const unzoned = await consumerUpdateIssuerFixture();
  const missing = await issueConsumerUpdateAdmission({
    ...unzoned.input,
    readZone: async () => {
      throw new NodeZoneRefusal(
        'node-zone-missing',
        '/fixture/etc/stitch/zone',
        'absent',
      );
    },
  }).catch((error: unknown) => error);
  expect(missing).toBeInstanceOf(NodeZoneRefusal);
  expect(unzoned.calls).toHaveLength(0);
});

test('an issuer on an outer node still answers its own node, which is no call to another one', async () => {
  const f = await consumerUpdateIssuerFixture();
  f.setIdentity(f.input.caller);
  let zoneReads = 0;
  const admitted = await issueConsumerUpdateAdmission({
    ...f.input,
    readZone: async () => {
      zoneReads++;
      return { zone: 'outer', file: '/fixture/etc/stitch/zone' };
    },
  });
  expect(admitted.exactProof).toEqual(f.proof);
  expect(f.calls).toHaveLength(0);
  expect(zoneReads).toBe(0);
});

test('unknown caller reads neither identity nor native status', async () => {
  const f = await consumerUpdateIssuerFixture();
  f.setIdentity('unknown');
  await expect(
    issueConsumerUpdateAdmission({ ...f.input, caller: 'unknown' }),
  ).rejects.toThrow('not admitted');
  expect(f.identityReads()).toBe(0);
  expect(f.localReads()).toBe(0);
  expect(f.calls).toHaveLength(0);
});

test('failed SDK identity cannot fall back to local proof or a guessed nodeId', async () => {
  const f = await consumerUpdateIssuerFixture();
  f.input.client.status = async () => {
    throw new Error('identity-unavailable');
  };
  await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow(
    'identity-unavailable',
  );
  expect(f.localReads()).toBe(0);
  expect(f.calls).toHaveLength(0);
  expect(f.targets()).toBe(0);
});

test('missing local proof retains only this lease refusal as an internal cause', async () => {
  const f = await consumerUpdateIssuerFixture();
  f.setIdentity(f.input.caller);
  f.setRead(() => {
    const value = f.status(f.proof);
    return {
      ...value,
      consumerUpdates: {
        ...value.consumerUpdates,
        proofs: [],
        refusals: [
          { leaseId: crypto.randomUUID(), reason: 'unrelated-refusal' },
          { leaseId: f.input.request.leaseId, reason: 'owner-path-unavailable' },
        ],
      },
    };
  });
  const error = await issueConsumerUpdateAdmission(f.input).catch(
    (error: unknown) => error,
  );
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) throw new Error('expected issuer refusal');
  expect(error.message).toBe('Consumer update peer has no unique live owner lease');
  expect(error.cause).toBeInstanceOf(Error);
  if (!(error.cause instanceof Error)) throw new Error('expected native refusal cause');
  expect(error.cause.message).toBe('owner-path-unavailable');
  expect(f.targets()).toBe(0);
  expect(f.calls).toHaveLength(0);
});

test.each(['stale', 'missing-lease', 'wrong-node'])(
  'self caller refuses %s local proof',
  async (mode) => {
    const f = await consumerUpdateIssuerFixture();
    f.setIdentity(f.input.caller);
    const changed = structuredClone(f.proof);
    if (mode === 'stale')
      changed.capturedAt = new Date(Date.now() - 61_000).toISOString();
    if (mode === 'wrong-node') changed.lease.launch.nodeId = 'another-node';
    f.setRead(() => {
      const value = f.status(changed);
      return mode === 'missing-lease'
        ? { ...value, consumerUpdates: { ...value.consumerUpdates, proofs: [] } }
        : value;
    });
    await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow();
    expect(f.targets()).toBe(0);
    expect(f.calls).toHaveLength(0);
  },
);

test.each(['root', 'lock', 'nonce'])(
  'self caller refuses changed %s between native reads',
  async (mode) => {
    const f = await consumerUpdateIssuerFixture();
    f.setIdentity(f.input.caller);
    const changed = structuredClone(f.proof);
    if (mode === 'root') changed.lease.launch.consumerRoot += '/other';
    if (mode === 'lock') changed.lease.lockIdentity.inode = '4';
    if (mode === 'nonce') changed.lease.nonce = crypto.randomUUID();
    f.setRead((number) => f.status(number === 1 ? f.proof : changed));
    await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow();
    expect(f.targets()).toBe(1);
    expect(f.calls).toHaveLength(0);
    expect(
      (await readdir(f.input.profile.stateRoot)).filter((name) => name.endsWith('.json')),
    ).toEqual([]);
  },
);

test.each([false, true])(
  'abort during local read cannot sign or return cached admission (cached=%s)',
  async (cached) => {
    const f = await consumerUpdateIssuerFixture();
    f.setIdentity(f.input.caller);
    if (cached) await issueConsumerUpdateAdmission(f.input);
    const before = (await readdir(f.input.profile.stateRoot).catch(() => [])).filter(
      (name) => name.endsWith('.json'),
    );
    const controller = new AbortController();
    f.setRead(() => {
      controller.abort(new Error('cancelled-local-read'));
      return f.status(f.proof);
    });
    await expect(
      issueConsumerUpdateAdmission({ ...f.input, signal: controller.signal }),
    ).rejects.toThrow('cancelled-local-read');
    expect(f.targets()).toBe(cached ? 1 : 0);
    expect(
      (await readdir(f.input.profile.stateRoot)).filter((name) => name.endsWith('.json')),
    ).toEqual(before);
    expect(f.calls).toHaveLength(0);
  },
);

test('the service cancellation signal reaches the local owning reader', async () => {
  const f = await consumerUpdateIssuerFixture();
  f.setIdentity(f.input.caller);
  const controller = new AbortController();
  const signals: (AbortSignal | undefined)[] = [];
  await issueConsumerUpdateAdmission({
    ...f.input,
    signal: controller.signal,
    readLocalStatus: async (input) => {
      signals.push(input.signal);
      return f.status(f.proof);
    },
  });
  expect(signals).toEqual([controller.signal, controller.signal]);
  expect(f.calls).toHaveLength(0);
});

test('abort after reading cached signed bytes refuses their return', async () => {
  const f = await consumerUpdateIssuerFixture();
  f.setIdentity(f.input.caller);
  await issueConsumerUpdateAdmission(f.input);
  const controller = new AbortController();
  let cacheReads = 0;
  await expect(
    issueConsumerUpdateAdmission({
      ...f.input,
      signal: controller.signal,
      readIssuance: async (...args) => {
        cacheReads++;
        const cached = await readConsumerUpdateIssuance(...args);
        expect(cached).not.toBeNull();
        controller.abort(new Error('cancelled-cached-read'));
        return cached;
      },
    }),
  ).rejects.toThrow('cancelled-cached-read');
  expect(cacheReads).toBe(1);
  expect(f.targets()).toBe(1);
  expect(f.localReads()).toBe(3);
});

test('a cached admission is judged by the one receipt verifier, and its refusal keeps the cause', async () => {
  const f = await consumerUpdateIssuerFixture();
  f.setIdentity(f.input.caller);
  const response = await issueConsumerUpdateAdmission(f.input);
  const publicKeyPem = await readFile(f.input.profile.publicKeyPath, 'utf8');
  expect(() =>
    assertConsumerUpdateCachedAdmission(response, f.proof, publicKeyPem),
  ).not.toThrow();
  const otherUpdater = structuredClone(f.proof);
  otherUpdater.lease.launch.updaterDigest = 'd'.repeat(64);
  let refusal: unknown;
  try {
    assertConsumerUpdateCachedAdmission(response, otherUpdater, publicKeyPem);
  } catch (error) {
    refusal = error;
  }
  if (!(refusal instanceof Error)) throw new Error('cached admission was not refused');
  expect(refusal.message).toContain('cached admission');
  expect(String(refusal.cause)).toContain('root or updater revision');
  const stranger = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).publicKey;
  expect(() => assertConsumerUpdateCachedAdmission(response, f.proof, stranger)).toThrow(
    'cached admission',
  );
});
