import { lstat, mkdir, readFile, realpath, symlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from './command.ts';
import { isMissing } from './fs-presence.ts';
import { PackageSupplyMetadataSchema } from './package-supply-contract.ts';
import { withRunScratch } from './run-scratch.ts';

export const SdkMetadataSchema = PackageSupplyMetadataSchema.extend({
  name: z.string(),
  version: z.string(),
  os: z.array(z.string()).optional(),
  cpu: z.array(z.string()).optional(),
});

/** Resolve caches can outlive an install. A closer package on disk must never be hidden by them. */
export async function nearestPackage(name: string, requester: string): Promise<string> {
  let directory = requester;
  while (true) {
    const candidate = path.join(directory, 'node_modules', name);
    try {
      await lstat(candidate);
    } catch (cause) {
      if (!isMissing(cause)) throw cause;
      const parent = path.dirname(directory);
      if (parent === directory)
        throw new Error(`devkit-sdk-package-unavailable: ${name} from ${requester}`);
      directory = parent;
      continue;
    }
    // An existing broken install cannot fall back to a cached outer provider.
    return await realpath(candidate);
  }
}

/** A directory may hold a `package.json` that names no package (a module-type marker). */
const PackageNameSchema = z.object({ name: z.string().optional() });

async function packageOwner(entry: string, name: string) {
  let directory = path.dirname(entry);
  while (true) {
    try {
      const manifest: unknown = JSON.parse(
        await readFile(path.join(directory, 'package.json'), 'utf8'),
      );
      if (PackageNameSchema.parse(manifest).name === name)
        return { root: directory, metadata: SdkMetadataSchema.parse(manifest) };
    } catch (cause) {
      if (!isMissing(cause)) throw cause;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`devkit-sdk-owner-not-found: ${name}`);
    directory = parent;
  }
}

/**
 * What one specifier is resolved from: a directory, as code there imports it, or the exports of an
 * installed package (`exportsOf`), as any importer outside that package reads them.
 */
export type SdkResolveRequest =
  | { readonly specifier: string; readonly from: string }
  | { readonly specifier: string; readonly exportsOf: { name: string; root: string } };

/** One fresh resolver run answers every request, so a resolve cache cannot conceal an install. */
const RESOLVER_PROGRAM =
  'console.log(JSON.stringify(JSON.parse(process.argv[1]).map(({ specifier, from }) => { try { return Bun.resolveSync(specifier, from); } catch { return null; } })));';
const RESOLVER_TIMEOUT_MS = 30_000;
const RESOLVER_OUTPUT_MAX_BYTES = 1024 * 1024;

/**
 * A directory per package whose only content is `node_modules/<name>` linked to the package, so
 * resolving there reads the package's `exports` and nothing else. Resolving from inside the package
 * instead applies its own `tsconfig.json` `paths`: a workspace package that maps its public
 * subpaths to its sources (`stitchkit/application` → `src/entrypoints/application.ts`) then
 * disagrees with every importer, which reads `dist`, and the agreement check called a correct
 * workspace link a shadow provider.
 */
async function exportsOrigins(
  base: string,
  requests: readonly SdkResolveRequest[],
): Promise<Map<string, string>> {
  const origins = new Map<string, string>();
  for (const request of requests) {
    if (!('exportsOf' in request)) continue;
    const { name, root } = request.exportsOf;
    const key = `${name}\0${root}`;
    if (origins.has(key)) continue;
    const origin = path.join(base, String(origins.size));
    const link = path.join(origin, 'node_modules', name);
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(root, link, 'dir');
    origins.set(key, origin);
  }
  return origins;
}

export async function resolveInFreshProcess(
  requests: readonly SdkResolveRequest[],
  cwd: string,
  bunExecutable: string,
): Promise<Array<string | null>> {
  if (!path.isAbsolute(bunExecutable))
    throw new Error('devkit-sdk-resolver-runtime-must-be-absolute');
  if (requests.length === 0) return [];
  if (!requests.some((request) => 'exportsOf' in request))
    return await resolvePlainRequests(requests, cwd, bunExecutable);
  return await withRunScratch({ prefix: 'devkit-sdk-exports' }, async (scratch) => {
    const origins = await exportsOrigins(scratch.root, requests);
    return await resolvePlainRequests(
      requests.map((request) =>
        'exportsOf' in request
          ? {
              specifier: request.specifier,
              from:
                origins.get(`${request.exportsOf.name}\0${request.exportsOf.root}`) ?? '',
            }
          : request,
      ),
      cwd,
      bunExecutable,
    );
  });
}

async function resolvePlainRequests(
  requests: ReadonlyArray<{ specifier: string; from?: string; exportsOf?: unknown }>,
  cwd: string,
  bunExecutable: string,
): Promise<Array<string | null>> {
  const resolved = await runFiniteCommand({
    argv: [
      await realpath(bunExecutable),
      '--no-install',
      '--eval',
      RESOLVER_PROGRAM,
      '--',
      JSON.stringify(requests),
    ],
    cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: RESOLVER_OUTPUT_MAX_BYTES } },
    timeoutMs: RESOLVER_TIMEOUT_MS,
  });
  if (resolved.exitCode !== 0) throw new Error(`devkit-sdk-resolver-failed: from ${cwd}`);
  return z
    .array(z.string().nullable())
    .parse(JSON.parse(commandText(resolved, 'stdout', { trim: true })));
}

/**
 * Package export resolution is authoritative; Bun's ordinary outer install symlinks are allowed.
 * A specifier resolved through the package's exports (`own`) and from the requester (`seen`) agree
 * only when no alias, override or closer copy stands between them.
 */
export async function verifyProviderResolution(input: {
  name: string;
  specifier: string;
  requester: string;
  expectedRoot: string;
  own: string | null | undefined;
  seen: string | null | undefined;
}) {
  if (!input.own || !input.seen)
    throw new Error(
      `devkit-sdk-package-unavailable: ${input.specifier} from ${input.requester}`,
    );
  const [entry, provider] = await Promise.all([
    realpath(input.own),
    realpath(input.seen),
  ]);
  const owner = await packageOwner(entry, input.name);
  if (owner.root !== input.expectedRoot || provider !== entry)
    throw new Error(
      `devkit-sdk-shadow-provider-or-stale-resolution: ${input.specifier} from ${input.requester} resolves to ${provider}, ${
        provider.split(path.sep).includes('node_modules')
          ? 'a closer or stale copy of the package'
          : 'a path alias outside any installed package'
      }, instead of ${entry}`,
    );
  return { entry, ...owner };
}

/** An explicit platform package is required on its named host, not on another target. */
export function requiredOnThisHost(name: string): boolean {
  const target = /binding-(linux|darwin)-(x64|arm64)(?:-|$)/.exec(name);
  if (target && (target[1] !== process.platform || target[2] !== process.arch))
    return false;
  const libc = z
    .object({ header: z.object({ glibcVersionRuntime: z.string().optional() }) })
    .safeParse(process.report?.getReport());
  if (process.platform !== 'linux' || !libc.success) return true;
  if (name.endsWith('-musl')) return !libc.data.header.glibcVersionRuntime;
  if (name.endsWith('-gnu')) return Boolean(libc.data.header.glibcVersionRuntime);
  return true;
}
