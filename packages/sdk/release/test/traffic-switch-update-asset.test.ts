import { expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireHostTrafficSwitchArchitecture } from '../../../../scripts/traffic-switch.ts';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import {
  type GithubReleasesNodeUpdateSource,
  materializeGithubReleaseSuite,
  readGithubReleaseHead,
} from '../src/node/update/source-github-releases.ts';
import { trafficSwitchAssetName } from '../src/traffic-switch/node-install.ts';

/*
 * `devkit update` from signed GitHub Releases takes the node's traffic switch for this machine
 * beside the archive, and only with the digest the signed `SHA256SUMS` gives it. The release is
 * served from a loopback stand-in of the GitHub API.
 */

const roots = temporaryRoots();
const VERSION = '9.1.0';

interface Release {
  /** What the release lists as the switch, signed; null for a release without one. */
  signedSwitch: Uint8Array | null;
  /** What the asset URL actually serves. */
  servedSwitch: Uint8Array | null;
}

async function serveRelease(release: Release) {
  const keys = generateKeyPairSync('ed25519');
  const root = await roots('switch-update-');
  const publicKeyFile = path.join(root, 'release.pem');
  await writeFile(
    publicKeyFile,
    String(keys.publicKey.export({ type: 'spki', format: 'pem' })),
  );
  const arch = requireHostTrafficSwitchArchitecture();
  const switchName = trafficSwitchAssetName(VERSION, arch);
  const archiveName = `stitchdevkit-${VERSION}.tgz`;
  const archive = new TextEncoder().encode('archive');
  const sums = [
    `${sha256Hex(archive)}  ${archiveName}`,
    ...(release.signedSwitch
      ? [`${sha256Hex(release.signedSwitch)}  ${switchName}`]
      : []),
  ].join('\n');
  const sumsText = `${sums}\n`;
  const signature = sign(null, Buffer.from(sumsText), keys.privateKey);
  const assets: Record<string, Uint8Array | string> = {
    [archiveName]: archive,
    SHA256SUMS: sumsText,
    'SHA256SUMS.sig': new Uint8Array(signature),
    ...(release.servedSwitch ? { [switchName]: release.servedSwitch } : {}),
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/repos/example/stitchdevkit/releases/latest')
        return Response.json({
          tag_name: `v${VERSION}`,
          assets: Object.entries(assets).map(([name, bytes]) => ({
            name,
            browser_download_url: `${url.origin}/assets/${name}`,
            size: typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.byteLength,
          })),
        });
      const body = assets[url.pathname.replace('/assets/', '')];
      return body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(typeof body === 'string' ? body : Buffer.from(body));
    },
  });
  const source: GithubReleasesNodeUpdateSource = {
    kind: 'github-releases',
    repository: 'example/stitchdevkit',
    publicKeyFile,
    apiBaseUrl: `http://127.0.0.1:${server.port}`,
  };
  return { root, source, switchName, close: () => server.stop(true) };
}

/* The switch ships for Linux only; elsewhere the release names no asset for the machine. */
const linuxOnly = testRequiring(needs.linux());

linuxOnly(
  'the switch the signed release lists for this machine arrives beside the archive',
  async () => {
    const bytes = new TextEncoder().encode('switch binary');
    const served = await serveRelease({ signedSwitch: bytes, servedSwitch: bytes });
    try {
      const head = await readGithubReleaseHead({ source: served.source });
      expect(head.trafficSwitch?.name).toBe(served.switchName);
      expect(head.trafficSwitch?.sha256).toBe(sha256Hex(bytes));
      const suite = await materializeGithubReleaseSuite({
        source: served.source,
        head,
        destination: path.join(served.root, 'suite'),
      });
      expect(suite.trafficSwitch).toEqual({
        path: path.join(served.root, 'suite', served.switchName),
        sha256: sha256Hex(bytes),
        version: VERSION,
      });
      expect(new Uint8Array(await readFile(suite.trafficSwitch?.path ?? ''))).toEqual(
        bytes,
      );
      expect((await stat(suite.trafficSwitch?.path ?? '')).mode & 0o777).toBe(0o755);
    } finally {
      served.close();
    }
  },
);

linuxOnly(
  'a switch whose bytes are not the signed ones stops the update before it installs anything',
  async () => {
    const served = await serveRelease({
      signedSwitch: new TextEncoder().encode('switch binary'),
      servedSwitch: new TextEncoder().encode('substituted binary'),
    });
    try {
      const head = await readGithubReleaseHead({ source: served.source });
      const refused = await materializeGithubReleaseSuite({
        source: served.source,
        head,
        destination: path.join(served.root, 'suite'),
      }).then(
        () => null,
        (error: unknown) => error,
      );
      if (!(refused instanceof NodeUpdateRefusal)) throw refused;
      expect(refused.externalDetail()).toContain('checksum-mismatch');
    } finally {
      served.close();
    }
  },
);

test('a release that lists no switch updates the node without one', async () => {
  const served = await serveRelease({ signedSwitch: null, servedSwitch: null });
  try {
    const head = await readGithubReleaseHead({ source: served.source });
    expect(head.trafficSwitch).toBeUndefined();
    const suite = await materializeGithubReleaseSuite({
      source: served.source,
      head,
      destination: path.join(served.root, 'suite'),
    });
    expect(suite.trafficSwitch).toBeNull();
  } finally {
    served.close();
  }
});
