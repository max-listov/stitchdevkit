import { describe, expect, test } from 'bun:test';
import { readPublishedArtifact } from '../src/artifact-channel/manifest.ts';
import {
  makeChannel,
  sampleManifest,
  TEST_KEYS,
} from './artifact-channel-gate-helpers.ts';

describe('defineReleaseArtifactChannel validation', () => {
  test('accepts valid manual and self-publishing declarations', () => {
    const manual = makeChannel();
    expect(manual.id).toBe('cli');

    const auto = makeChannel({
      publication: {
        baseUrl: 'https://api.example.com',
        distributionDir: '/var/lib/example/cli',
        command: ['bun', 'run', 'cli:publish'],
        secrets: {
          SIGNING_KEY_FILE: { file: '/etc/example/key.pem', as: 'path' },
        },
      },
    });
    expect(auto.publication?.distributionDir).toBe('/var/lib/example/cli');
  });

  test('refuses empty required strings, non-http URLs and relative secret or distribution paths', () => {
    expect(() => makeChannel({ id: '   ' })).toThrow();
    expect(() => makeChannel({ artifactName: '' })).toThrow();
    expect(() => makeChannel({ label: '' })).toThrow();
    expect(() => makeChannel({ manualRecovery: ' ' })).toThrow();
    expect(() => makeChannel({ manifestUrl: 'file:///tmp/manifest.json' })).toThrow();
    expect(() =>
      makeChannel({
        publication: {
          baseUrl: 'ftp://example.com',
          distributionDir: '/var/lib/example/cli',
          command: ['bun', 'run', 'cli:publish'],
        },
      }),
    ).toThrow();
    expect(() =>
      makeChannel({
        publication: {
          baseUrl: 'https://api.example.com',
          distributionDir: 'relative/dist',
          command: ['bun', 'run', 'cli:publish'],
        },
      }),
    ).toThrow();
    expect(() =>
      makeChannel({
        publication: {
          baseUrl: 'https://api.example.com',
          distributionDir: '/var/lib/example/cli',
          command: ['bun', 'run', 'cli:publish'],
          secrets: {
            TOKEN: { file: 'relative/secret.txt', as: 'value' },
          },
        },
      }),
    ).toThrow();
    expect(() => makeChannel({ trust: { keys: {} } })).toThrow(
      /at least one signing key/,
    );
    expect(() => makeChannel({ trust: { keys: { '  ': '   ' } } })).toThrow();
    expect(() => makeChannel({ trust: { keys: { bad: 'not-an-ed25519-key' } } })).toThrow(
      /Ed25519/,
    );
    expect(() =>
      makeChannel({
        trust: {
          keys: JSON.parse(
            `{"__proto__":${JSON.stringify(Object.values(TEST_KEYS.trust.keys)[0] ?? '')}}`,
          ),
        },
      }),
    ).toThrow(/prototype/);
    expect(() =>
      makeChannel({ requireSignature: false, trust: TEST_KEYS.trust }),
    ).toThrow(/trust cannot be provided when requireSignature is false/);
    expect(() =>
      makeChannel({
        publication: {
          baseUrl: 'https://api.example.com',
          distributionDir: '/var/lib/example/cli',
          command: ['bun', 'run', 'cli:publish'],
          cwd: '../outside',
        },
      }),
    ).toThrow(/safe relative path/);
    expect(() =>
      makeChannel({
        publication: {
          baseUrl: 'https://api.example.com',
          distributionDir: '/var/lib/example/cli',
          command: ['bun', 'run', 'cli:publish'],
          cwd: '/tmp/outside',
        },
      }),
    ).toThrow(/safe relative path/);
  });

  test('accepts stitchkit-cli-distribution preset on unpublishedState', () => {
    const channel = makeChannel({ unpublishedState: 'stitchkit-cli-distribution' });
    expect(channel.unpublishedState).toBe('stitchkit-cli-distribution');
  });
});

describe('readPublishedArtifact', () => {
  test('parses valid manifest, maps 404 and matching 503 to null, and fails closed on errors', async () => {
    const valid = sampleManifest();
    const okFetch = async () =>
      new Response(JSON.stringify(valid), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const parsed = await readPublishedArtifact(
      'https://api.example.com/cli/manifest.json',
      { expectedName: 'example-cli', label: 'CLI', fetch: okFetch },
    );
    expect(parsed).toEqual(valid);

    // 404 -> null
    const notFoundFetch = async () => new Response('not found', { status: 404 });
    expect(
      await readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        fetch: notFoundFetch,
      }),
    ).toBeNull();

    // 503 without a declared bodyIncludes is an outage, never an empty channel
    const empty503Fetch = async () => new Response('not published yet', { status: 503 });
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        fetch: empty503Fetch,
      }),
    ).rejects.toThrow('manifest unavailable: HTTP 503');

    // 503 with matching unpublishedState -> null
    expect(
      await readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        unpublishedState: { status: 503, bodyIncludes: 'not published yet' },
        fetch: empty503Fetch,
      }),
    ).toBeNull();

    // 404 when unpublishedState expects 503 is a misconfiguration, NOT an empty channel
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        unpublishedState: 'stitchkit-cli-distribution',
        fetch: notFoundFetch,
      }),
    ).rejects.toThrow(/manifest unavailable: HTTP 404/);

    // Custom 404 unpublishedState enforces bodyIncludes instead of unconditionally accepting any 404
    expect(
      await readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        unpublishedState: { status: 404, bodyIncludes: 'CHANNEL_EMPTY' },
        fetch: async () => new Response('CHANNEL_EMPTY', { status: 404 }),
      }),
    ).toBeNull();
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        unpublishedState: { status: 404, bodyIncludes: 'CHANNEL_EMPTY' },
        fetch: notFoundFetch,
      }),
    ).rejects.toThrow(/manifest unavailable: HTTP 404/);

    // 503 with non-matching unpublishedState -> throws
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        unpublishedState: { status: 503, bodyIncludes: 'CHANNEL_EMPTY' },
        fetch: empty503Fetch,
      }),
    ).rejects.toThrow(/manifest unavailable: HTTP 503/);

    // Oversized manifest body (> 256 KiB) refuses without unbounded buffering
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        fetch: async () => new Response('x'.repeat(260 * 1024), { status: 200 }),
      }),
    ).rejects.toThrow(/exceeds .* byte limit/);

    // Signature/trust enforcement when requested on readPublishedArtifact
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        requireSignature: true,
        fetch: async () =>
          new Response(JSON.stringify(sampleManifest({ signature: undefined })), {
            status: 200,
          }),
      }),
    ).rejects.toThrow(/manifest has no signature/);
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        trust: TEST_KEYS.trust,
        fetch: async () =>
          new Response(JSON.stringify({ ...valid, version: '9.9.9' }), { status: 200 }),
      }),
    ).rejects.toThrow(/manifest signature rejected/);

    // 500 -> throws
    const serverErrorFetch = async () => new Response('internal error', { status: 500 });
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        fetch: serverErrorFetch,
      }),
    ).rejects.toThrow(/manifest unavailable: HTTP 500/);

    // wrong expectedName -> throws naming both
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        expectedName: 'other-cli',
        label: 'CLI',
        fetch: okFetch,
      }),
    ).rejects.toThrow(/other-cli.*example-cli/);

    // invalid schema -> throws
    const badSchemaFetch = async () =>
      new Response(JSON.stringify({ name: 'example-cli' }), { status: 200 });
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        fetch: badSchemaFetch,
      }),
    ).rejects.toThrow(/invalid manifest/);

    // network error wraps with label, URL and cause
    const rootCause = new TypeError('connect ECONNREFUSED');
    const networkFailFetch = async () => {
      throw rootCause;
    };
    let caught: unknown;
    try {
      await readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        fetch: networkFailFetch,
      });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error('Expected readPublishedArtifact to throw an Error');
    }
    expect(caught.message).toContain('CLI');
    expect(caught.message).toContain('https://api.example.com/cli/manifest.json');
    expect(caught.cause).toBe(rootCause);
  });
});
