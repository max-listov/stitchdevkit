import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireHostTrafficSwitchArchitecture } from '../../../../../scripts/traffic-switch.ts';
import type { TemporaryRoot } from '../../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { packageArchiveName } from '../../../src/package-artifact.ts';
import { DEVKIT_PACKAGE_NAME } from '../../../src/package-identity.ts';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { configureNodeUpdateSource } from '../../src/node/update/configuration.ts';
import type { NodeUpdateProof } from '../../src/node/update/contract.ts';
import { trafficSwitchAssetName } from '../../src/traffic-switch/node-install.ts';

/** Loopback signed GitHub Releases server recording every requested path. */
export async function startSignedGithubSwitchRelease(input: {
  roots: TemporaryRoot;
  version: string;
  signedSwitch: Uint8Array | null;
  servedSwitch?: Uint8Array | null;
}) {
  const keys = generateKeyPairSync('ed25519');
  const root = await input.roots('github-switch-release-');
  const publicKeyFile = path.join(root, 'release.pem');
  await writeFile(
    publicKeyFile,
    String(keys.publicKey.export({ type: 'spki', format: 'pem' })),
  );
  const arch = requireHostTrafficSwitchArchitecture();
  const switchName = trafficSwitchAssetName(input.version, arch);
  const archiveName = packageArchiveName(DEVKIT_PACKAGE_NAME, input.version);
  const archive = new TextEncoder().encode(`archive-${input.version}`);
  const servedSwitch =
    input.servedSwitch === undefined ? input.signedSwitch : input.servedSwitch;
  const sumsText = `${[
    `${sha256Hex(archive)}  ${archiveName}`,
    ...(input.signedSwitch ? [`${sha256Hex(input.signedSwitch)}  ${switchName}`] : []),
  ].join('\n')}\n`;
  const signature = sign(null, Buffer.from(sumsText), keys.privateKey);
  const assets: Record<string, Uint8Array | string> = {
    [archiveName]: archive,
    SHA256SUMS: sumsText,
    'SHA256SUMS.sig': new Uint8Array(signature),
    ...(servedSwitch ? { [switchName]: servedSwitch } : {}),
  };
  const requested: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requested.push(url.pathname);
      if (url.pathname === '/repos/example/devkit/releases/latest') {
        return Response.json({
          tag_name: `v${input.version}`,
          assets: Object.entries(assets).map(([name, bytes]) => ({
            name,
            browser_download_url: `${url.origin}/assets/${name}`,
            size: typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.byteLength,
          })),
        });
      }
      const body = assets[url.pathname.replace('/assets/', '')];
      return body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(typeof body === 'string' ? body : Buffer.from(body));
    },
  });
  return {
    root,
    publicKeyFile,
    archiveName,
    switchName,
    apiBaseUrl: `http://127.0.0.1:${server.port}`,
    requested,
    close: () => server.stop(true),
  };
}

/** Isolated Linux node configured against a loopback signed GitHub Releases server. */
export async function createGithubSwitchNode(input: {
  roots: TemporaryRoot;
  installedVersion: string;
  publicKeyFile: string;
  apiBaseUrl: string;
}) {
  const root = await input.roots('github-switch-node-');
  const targetRoot = path.join(root, 'target');
  const homeDirectory = path.join(root, 'home');
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot, homeDirectory });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(path.join(paths.libraryRoot, input.installedVersion), { recursive: true });
  await mkdir(homeDirectory, { recursive: true });
  await rm(path.join(paths.libraryRoot, 'current'), { force: true });
  await symlink(input.installedVersion, path.join(paths.libraryRoot, 'current'));
  await writeFile(
    paths.profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'switch-fixture',
      environment: 'production',
      stateRoot: paths.stateRoot,
    }),
  );
  await configureNodeUpdateSource({
    platform: 'linux',
    targetRoot,
    homeDirectory,
    source: {
      kind: 'github-releases',
      repository: 'example/devkit',
      publicKeyFile: input.publicKeyFile,
      apiBaseUrl: input.apiBaseUrl,
    },
  });
  return { root, targetRoot, homeDirectory, paths };
}

export function verifiedProof(version: string): NodeUpdateProof {
  return {
    version,
    planeVersion: version,
    resident: 'not-declared',
    available: null,
    inventory: { outcome: 'ok', errors: 0 },
  };
}
