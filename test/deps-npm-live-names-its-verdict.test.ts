import { afterAll, beforeAll, expect, test } from 'bun:test';
import { npmRegistryLiveVerdict } from '../scripts/deps-npm-live.ts';
import {
  type PackageRegistry,
  startPackageRegistry,
} from './fixtures/package-registry.ts';

/*
 * The live check of the public registry, judged here against a loopback registry with known
 * contents: what it says when the registry answers `/<name>/latest`, when it does not, and when it
 * cannot be reached. The live run itself is never part of the gates.
 */

let registry: PackageRegistry;

beforeAll(async () => {
  registry = await startPackageRegistry({
    upstream: null,
    packages: [
      { name: 'plain', distTags: { latest: '4.6.7' }, versions: { '4.6.7': {} } },
      {
        name: '@scope/client',
        distTags: { latest: '7.10.1' },
        versions: { '7.10.1': {} },
      },
      {
        name: 'only-rc',
        distTags: { latest: '2.0.0-rc.1' },
        versions: { '1.0.0': {}, '2.0.0-rc.1': {} },
      },
    ],
  });
});

afterAll(() => registry?.close());

test('a registry that answers the latest release of a plain and of a scoped name passes', async () => {
  const verdict = await npmRegistryLiveVerdict({
    registryUrl: registry.url,
    probes: ['plain', '@scope/client'],
  });
  const host = new URL(registry.url).host;
  expect(verdict).toEqual({
    ok: true,
    lines: [
      `✓ ${host} answers plain/latest: 4.6.7`,
      `✓ ${host} answers @scope/client/latest: 7.10.1`,
    ],
  });
  expect(registry.requests.map((request) => request.path)).toContain(
    '/@scope%2Fclient/latest',
  );
});

test('a name the registry answers only with its whole document is named', async () => {
  const verdict = await npmRegistryLiveVerdict({
    registryUrl: registry.url,
    probes: ['only-rc'],
  });
  expect(verdict.ok).toBe(false);
  expect(verdict.lines).toEqual([
    expect.stringMatching(/^npm-registry-latest-unanswered: /u),
  ]);
});

test('a registry that cannot be reached is refused by name, with the cause', async () => {
  const verdict = await npmRegistryLiveVerdict({
    registryUrl: 'http://127.0.0.1:1',
    probes: ['plain'],
  });
  expect(verdict.ok).toBe(false);
  expect(verdict.lines).toEqual([
    expect.stringMatching(
      /^npm-registry-unreachable: 127\.0\.0\.1:1: plain: .*Unable to connect/u,
    ),
  ]);
});
