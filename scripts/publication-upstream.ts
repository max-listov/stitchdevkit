import { createHash } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type ParseError, parse } from 'jsonc-parser';
import { Sha512IntegritySchema, sha512Integrity } from 'stitchdevkit/release/npm';
import { z } from 'zod';
import {
  requireExitZero,
  runFiniteCommand,
  TAR_ENVIRONMENT,
  TAR_EXECUTABLE,
} from '../packages/sdk/src/command.ts';
import { withRunScratch } from '../packages/sdk/src/run-scratch.ts';

const REQUEST_TIMEOUT_MS = 30_000;
const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
const TOTAL_ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;
const MetadataSchema = z.object({ name: z.string(), version: z.string() });
const RegistrySchema = MetadataSchema.extend({
  dist: z.object({ tarball: z.url(), integrity: Sha512IntegritySchema }),
});
type RegistryRequest = (url: URL, options: RequestInit) => Promise<Response>;

/** Proof of already published, unchanged dependency bytes, independent of packed inventory. */
export interface PublishedDependencyBytes {
  matches(file: string, bytes: Uint8Array): Promise<boolean>;
}

function lockedPackages(text: string): Map<string, string> {
  const errors: ParseError[] = [];
  const lock = z
    .object({ packages: z.record(z.string(), z.array(z.unknown())) })
    .parse(parse(text, errors, { allowTrailingComma: true }));
  if (errors.length) throw new Error('publication-upstream-lock-invalid');
  const identities = new Map<string, string>();
  for (const entry of Object.values(lock.packages)) {
    const [identity, , , integrity] = entry;
    if (typeof identity !== 'string' || typeof integrity !== 'string') continue;
    if (!Sha512IntegritySchema.safeParse(integrity).success) continue;
    const previous = identities.get(identity);
    if (previous !== undefined && previous !== integrity)
      throw new Error('publication-upstream-lock-identity-conflict');
    identities.set(identity, integrity);
  }
  return identities;
}

function registryUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'registry.npmjs.org' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error('publication-upstream-registry-url-refused');
  return url;
}

async function responseBytes(
  url: string,
  maxBytes: number,
  request: RegistryRequest,
): Promise<Uint8Array> {
  const response = await request(registryUrl(url), {
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok || !response.body)
    throw new Error(`publication-upstream-fetch-refused: HTTP ${response.status}`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes)
        throw new Error('publication-upstream-response-budget-exceeded');
      chunks.push(next.value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

/**
 * Read npm's original archive under the lockfile's integrity, then compare whole files.
 * New text in the same file cannot inherit the proof; no dependency names are exempt.
 * The temporary registry archives belong only to this audit and never ship to consumers.
 */
export async function withPublishedDependencyBytes<T>(
  input: { root: string; lockfile: string },
  action: (proof: PublishedDependencyBytes) => Promise<T>,
  request: RegistryRequest = fetch,
): Promise<T> {
  const locked = lockedPackages(await readFile(input.lockfile, 'utf8'));
  return await withRunScratch({ prefix: 'publication-upstream' }, async (scratch) => {
    const archives = new Map<
      string,
      Promise<{ file: string; members: Map<string, string>; prefix: string }>
    >();
    let archiveBytes = 0;
    const command = async (args: string[], maxBytes: number) => {
      const result = await runFiniteCommand({
        argv: [TAR_EXECUTABLE, ...args],
        cwd: scratch.root,
        environment: { declared: TAR_ENVIRONMENT },
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes } },
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      requireExitZero(result, 'Read original published dependency');
      return result.stdout;
    };
    const originalArchive = (name: string, version: string, integrity: string) => {
      const identity = `${name}@${version}`;
      let pending = archives.get(identity);
      if (!pending) {
        pending = (async () => {
          const metadata = RegistrySchema.parse(
            JSON.parse(
              new TextDecoder('utf-8', { fatal: true }).decode(
                await responseBytes(
                  `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
                  1024 * 1024,
                  request,
                ),
              ),
            ),
          );
          if (
            metadata.name !== name ||
            metadata.version !== version ||
            metadata.dist.integrity !== integrity
          )
            throw new Error('publication-upstream-registry-identity-mismatch');
          const bytes = await responseBytes(
            metadata.dist.tarball,
            ARCHIVE_MAX_BYTES,
            request,
          );
          if (sha512Integrity(bytes) !== integrity)
            throw new Error('publication-upstream-archive-integrity-mismatch');
          archiveBytes += bytes.byteLength;
          if (archiveBytes > TOTAL_ARCHIVE_MAX_BYTES)
            throw new Error('publication-upstream-total-archive-budget-exceeded');
          const file = path.join(
            scratch.root,
            `${createHash('sha256').update(identity).digest('hex')}.tgz`,
          );
          await writeFile(file, bytes, { flag: 'wx' });
          await chmod(file, 0o600);
          const listing = new TextDecoder('utf-8', { fatal: true })
            .decode(await command(['-tzf', file], 16 * 1024 * 1024))
            .trimEnd()
            .split('\n');
          if (listing.length > 65_536 || new Set(listing).size !== listing.length)
            throw new Error('publication-upstream-archive-members-invalid');
          const modes = new TextDecoder('utf-8', { fatal: true })
            .decode(await command(['-tvzf', file], 16 * 1024 * 1024))
            .trimEnd()
            .split('\n');
          if (modes.length !== listing.length)
            throw new Error('publication-upstream-archive-types-invalid');
          const prefixes = new Set(listing.map((member) => member.split('/')[0]));
          const prefix = [...prefixes][0];
          if (
            prefixes.size !== 1 ||
            !prefix ||
            !/^[a-z0-9._-]+$/iu.test(prefix) ||
            prefix === '.' ||
            prefix === '..' ||
            listing.some((member) => !member.startsWith(`${prefix}/`))
          )
            throw new Error('publication-upstream-archive-root-invalid');
          const members = new Map(
            listing.map((member, index) => [member, modes[index]?.slice(0, 1) ?? '']),
          );
          const packageMember = `${prefix}/package.json`;
          if (members.get(packageMember) !== '-')
            throw new Error('publication-upstream-archive-identity-unavailable');
          const publishedMetadata = MetadataSchema.parse(
            JSON.parse(
              new TextDecoder('utf-8', { fatal: true }).decode(
                await command(['-xOf', file, '--', packageMember], 1024 * 1024),
              ),
            ),
          );
          if (publishedMetadata.name !== name || publishedMetadata.version !== version)
            throw new Error('publication-upstream-archive-identity-mismatch');
          return {
            file,
            members,
            prefix,
          };
        })();
        archives.set(identity, pending);
      }
      return pending;
    };
    return await action({
      async matches(file, bytes) {
        const parts = file.split('/');
        if (parts[0] !== 'package' || parts[1] !== 'node_modules') return false;
        if (parts.some((part) => !part || part === '..' || part === '.')) return false;
        const start = parts.lastIndexOf('node_modules') + 1;
        const end = start + (parts[start]?.startsWith('@') ? 2 : 1);
        const name = parts.slice(start, end).join('/');
        if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) || end >= parts.length)
          return false;
        const directory = path.join(input.root, ...parts.slice(0, end));
        const metadata = MetadataSchema.parse(
          JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8')),
        );
        if (
          metadata.name !== name ||
          !Bun.semver.satisfies(metadata.version, metadata.version)
        )
          return false;
        const integrity = locked.get(`${name}@${metadata.version}`);
        if (!integrity) return false;
        const original = await originalArchive(name, metadata.version, integrity);
        const member = `${original.prefix}/${parts.slice(end).join('/')}`;
        // Both GNU and BSD tar interpret pattern characters in member arguments.
        // Refuse an ambiguous query rather than accepting a concatenation of files.
        if (/[?*[\\]/.test(member) || original.members.get(member) !== '-') return false;
        const published = await command(
          ['-xOf', original.file, '--', member],
          ARCHIVE_MAX_BYTES,
        );
        return (
          createHash('sha256').update(published).digest('hex') ===
          createHash('sha256').update(bytes).digest('hex')
        );
      },
    });
  });
}
