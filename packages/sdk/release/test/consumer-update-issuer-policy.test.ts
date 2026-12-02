import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import { ConsumerUpdateRunResultSchema } from '../src/consumer-update/run-contract.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { declareConsumerGates } from './consumer-owner-fixture.ts';

const tempRoot = temporaryRoots();

async function observePolicy(issuer?: string, failure?: string) {
  const root = await tempRoot('consumer-issuer-policy-');
  await declareConsumerGates(root);
  const output: string[] = [];
  let policyReads = 0;
  let profileReads = 0;
  const code = await runDevkitCli({
    args: ['consumer-update', root, '--json', ...(issuer ? ['--issuer', issuer] : [])],
    stdout: (line) => output.push(line),
    stderr: () => {},
    consumerUpdate: (input) =>
      runConsumerUpdate({
        ...input,
        readOriginProfile: async () => ({
          status: 'installed',
          profile: {
            schema: 'consumer-origin-profile/v1',
            originRoot: '/srv/origin',
            publicKeyPath: '/etc/stitchdevkit/origin.pub',
          },
          publicKeyPem: 'fixture-public-key',
        }),
        readOriginIssuer: async () => {
          policyReads++;
          if (failure) throw new Error(failure);
          return null;
        },
        readProfile: async () => {
          profileReads++;
          throw new Error('fixture-profile-boundary');
        },
      }),
  });
  return {
    code,
    policyReads,
    profileReads,
    result: ConsumerUpdateRunResultSchema.parse(JSON.parse(output.join(''))),
  };
}

test('the owner CLI refuses an invalid issuer policy before Wire or a worker exists', async () => {
  for (const reason of [
    'consumer-origin-issuer-unreadable: malformed policy',
    'EISDIR: issuer policy',
  ]) {
    const observed = await observePolicy(undefined, reason);
    expect(observed.code).toBe(1);
    expect(observed.result.status).toBe('failed');
    expect(observed.result.detail).toBe(reason);
    expect(observed.result.launchId).toBeNull();
    expect(observed.result.workerPid).toBeNull();
    expect(observed.policyReads).toBe(1);
    expect(observed.profileReads).toBe(0);
  }
});

test('an explicit issuer bypasses local policy and an absent policy permits the native boundary', async () => {
  const named = await observePolicy('named-node', 'must not read overridden policy');
  expect(named.policyReads).toBe(0);
  expect(named.profileReads).toBe(1);
  expect(named.result.issuer).toBe('named-node');
  expect(named.result.detail).toBe('fixture-profile-boundary');
  const absent = await observePolicy();
  expect(absent.policyReads).toBe(1);
  expect(absent.profileReads).toBe(1);
  expect(absent.result.detail).toBe('fixture-profile-boundary');
});
