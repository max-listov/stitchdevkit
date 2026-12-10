import { generateKeyPairSync, sign } from 'node:crypto';
import { sha256Hex } from '../../src/canonical-json.ts';
import type { DepsCommandRunner } from '../../src/deps/upgrade.ts';

export interface Ed25519KeyPair {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export function makeEd25519KeyPair(): Ed25519KeyPair {
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    publicKeyPem: String(pair.publicKey),
    privateKeyPem: String(pair.privateKey),
  };
}

export interface FakeReleaseSpec {
  readonly tagName: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly assets: Readonly<Record<string, Uint8Array>>;
}

export interface SignedReleaseServer {
  readonly url: string;
  readonly requests: string[];
  setReleases(repository: string, releases: readonly FakeReleaseSpec[]): void;
  close(): void;
}

export function signReleaseAssets(input: {
  readonly tagName: string;
  readonly signingKey: Ed25519KeyPair;
  readonly tarballs: Readonly<Record<string, Uint8Array>>;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly overrideSumsText?: string;
  readonly omitSums?: boolean;
  readonly omitSig?: boolean;
  readonly tamperAsset?: { readonly name: string; readonly bytes: Uint8Array };
  readonly corruptSig?: boolean;
}): FakeReleaseSpec {
  const sumsLines = Object.entries(input.tarballs).map(
    ([name, bytes]) => `${sha256Hex(bytes)}  ${name}`,
  );
  const sumsText = input.overrideSumsText ?? `${sumsLines.join('\n')}\n`;
  const sumsBytes = new TextEncoder().encode(sumsText);
  const sigBytes = new Uint8Array(sign(null, sumsBytes, input.signingKey.privateKeyPem));
  if (input.corruptSig && sigBytes.byteLength > 0) {
    sigBytes[0] = (sigBytes[0] ?? 0) ^ 0xff;
  }
  const assets: Record<string, Uint8Array> = { ...input.tarballs };
  if (input.tamperAsset !== undefined) {
    assets[input.tamperAsset.name] = input.tamperAsset.bytes;
  }
  if (!input.omitSums) assets.SHA256SUMS = sumsBytes;
  if (!input.omitSig) assets['SHA256SUMS.sig'] = sigBytes;
  return {
    tagName: input.tagName,
    ...(input.draft !== undefined ? { draft: input.draft } : {}),
    ...(input.prerelease !== undefined ? { prerelease: input.prerelease } : {}),
    assets,
  };
}

export function startSignedReleaseServer(
  initial: Readonly<Record<string, readonly FakeReleaseSpec[]>> = {},
): SignedReleaseServer {
  const byRepo = new Map<string, readonly FakeReleaseSpec[]>(Object.entries(initial));
  const requests: string[] = [];
  const server: Bun.Server<undefined> = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const url = new URL(request.url);
      requests.push(url.pathname);
      const base = `http://127.0.0.1:${server.port}`;
      const toPayload = (repo: string, rel: FakeReleaseSpec) => ({
        tag_name: rel.tagName,
        draft: rel.draft ?? false,
        prerelease: rel.prerelease ?? false,
        assets: Object.entries(rel.assets).map(([name, bytes]) => ({
          name,
          size: bytes.byteLength,
          browser_download_url: `${base}/download/${repo}/${encodeURIComponent(rel.tagName)}/${encodeURIComponent(name)}`,
        })),
      });

      const latestMatch = /^\/repos\/([^/]+\/[^/]+)\/releases\/latest$/u.exec(
        url.pathname,
      );
      if (latestMatch?.[1]) {
        const list = byRepo.get(latestMatch[1]) ?? [];
        const latest = list.find(
          (item) => item.draft !== true && item.prerelease !== true,
        );
        return latest === undefined
          ? new Response('not found', { status: 404 })
          : Response.json(toPayload(latestMatch[1], latest));
      }

      const listMatch = /^\/repos\/([^/]+\/[^/]+)\/releases$/u.exec(url.pathname);
      if (listMatch?.[1]) {
        const list = byRepo.get(listMatch[1]);
        return list === undefined
          ? new Response('not found', { status: 404 })
          : Response.json(list.map((rel) => toPayload(listMatch[1] ?? '', rel)));
      }

      const downloadMatch = /^\/download\/([^/]+\/[^/]+)\/([^/]+)\/([^/]+)$/u.exec(
        url.pathname,
      );
      if (downloadMatch?.[1] && downloadMatch[2] && downloadMatch[3]) {
        const list = byRepo.get(downloadMatch[1]) ?? [];
        const rel = list.find(
          (item) => item.tagName === decodeURIComponent(downloadMatch[2] ?? ''),
        );
        const bytes = rel?.assets[decodeURIComponent(downloadMatch[3])];
        return bytes === undefined
          ? new Response('not found', { status: 404 })
          : new Response(Buffer.from(bytes), {
              headers: { 'content-type': 'application/octet-stream' },
            });
      }
      return new Response('not found', { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    setReleases: (repository, releases) => {
      byRepo.set(repository, releases);
    },
    close: () => server.stop(true),
  };
}

export function stubDepsRunner(failOnInstall = false): DepsCommandRunner {
  return async ({ argv }) => {
    if (failOnInstall && argv.includes('install')) {
      return {
        exitCode: 1,
        signal: null,
        descendantsStopped: false,
        stdout: new Uint8Array(),
        stderr: new TextEncoder().encode('simulated bun install failure\n'),
      };
    }
    return {
      exitCode: 0,
      signal: null,
      descendantsStopped: false,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
    };
  };
}
