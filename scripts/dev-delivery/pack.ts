import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  acquireRunScratch,
  commandText,
  DEVKIT_PACKAGE_NAME,
  isMissing,
  requireExitZero,
  runFiniteCommand,
} from 'stitchdevkit';
import { z } from 'zod';
import { readHostAppsProfile } from '../../packages/sdk/release/src/host-apps/profile.ts';
import { formatDevGenerationName } from '../../packages/sdk/release/src/node/update/dev-build.ts';
import { readNodeZone } from '../../packages/sdk/release/src/node/zone.ts';
import { sha256Hex } from '../../packages/sdk/src/canonical-json.ts';
import { ambientEnvironmentWithoutInspector } from '../../packages/sdk/src/command.ts';
import { prepareLibraryPackage } from '../../packages/sdk/src/package-library.ts';

export const REPOSITORY_ROOT = path.resolve(import.meta.dir, '../..');
export const PACK_TIMEOUT_MS = 120_000;
export const CHECK_TIMEOUT_MS = 120_000;
export const SSH_TIMEOUT_MS = 300_000;
export const OUTPUT_LIMIT = 4 * 1024 * 1024;

const SSH_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface PackedDevBuild {
  version: string;
  buildHash: string;
  generationName: string;
  tarballName: string;
  tarballPath: string;
  suiteRoot: string;
  release: () => Promise<void>;
}

/** Refuse unsafe SSH aliases (such as leading `-` option injection or whitespace). */
export function assertSafeSshHost(host: string): string {
  if (!SSH_HOST_PATTERN.test(host)) {
    throw new Error(`dev-delivery-invalid-ssh-host: ${host}`);
  }
  return host;
}

/** Pack the current working tree's `packages/sdk` into a dev tarball with a deterministic SHA-256 `buildHash`. */
export async function packWorkingTreeDevBuild(input: {
  repositoryRoot?: string;
  runCheck?: boolean;
}): Promise<PackedDevBuild> {
  const repositoryRoot = path.resolve(input.repositoryRoot ?? REPOSITORY_ROOT);
  if (input.runCheck !== false) {
    const checked = await runFiniteCommand({
      argv: ['bun', 'run', '--cwd', 'packages/sdk', 'check'],
      cwd: repositoryRoot,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_LIMIT } },
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    requireExitZero(checked, 'fast dev typecheck (packages/sdk check)');
  }
  const scratch = await acquireRunScratch({ prefix: 'devkit-dev-build' });
  try {
    const prepared = await prepareLibraryPackage(
      path.join(repositoryRoot, 'packages/sdk'),
      DEVKIT_PACKAGE_NAME,
      { libraryCacheRoot: null },
    );
    let tarballName: string;
    let version: string;
    try {
      const pkg = z
        .object({ version: z.string().min(1) })
        .parse(
          JSON.parse(await readFile(path.join(prepared.root, 'package.json'), 'utf8')),
        );
      version = pkg.version;
      const packed = await runFiniteCommand({
        argv: [
          'bun',
          'pm',
          'pack',
          '--destination',
          scratch.root,
          '--ignore-scripts',
          '--gzip-level',
          '1',
          '--quiet',
        ],
        cwd: prepared.root,
        environment: ambientEnvironmentWithoutInspector(),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: OUTPUT_LIMIT } },
        timeoutMs: PACK_TIMEOUT_MS,
      });
      requireExitZero(packed, 'bun pm pack dev build');
      tarballName = path.basename(commandText(packed, 'stdout', { trim: true }));
    } finally {
      await prepared.release();
    }
    const tarballPath = path.join(scratch.root, tarballName);
    const bytes = new Uint8Array(await readFile(tarballPath));
    const buildHash = sha256Hex(bytes);
    return {
      version,
      buildHash,
      generationName: formatDevGenerationName(version, buildHash),
      tarballName,
      tarballPath,
      suiteRoot: scratch.root,
      release: () => scratch.release(),
    };
  } catch (error) {
    await scratch.release();
    throw error;
  }
}

/**
 * Fail-closed guardrails keeping dev builds on inner nodes: the machine's zone mark must say
 * `inner` (an outer node, and a machine without a zone, are refused), and a production profile
 * needs `--allow-production`.
 */
export async function assertInnerDevDeliveryTarget(input: {
  targetRoot: string;
  profileFile: string;
  allowProduction: boolean;
}): Promise<{ zone: 'inner'; environment: string | null }> {
  const { zone, file } = await readNodeZone({ targetRoot: input.targetRoot });
  if (zone === 'outer') {
    throw new Error(
      `dev-delivery-outer-node-refused: ${file} says outer; a working-tree build is never delivered to an outer node`,
    );
  }
  const profile = await readHostAppsProfile({ profileFile: input.profileFile }).catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  if (profile?.environment === 'production' && !input.allowProduction) {
    throw new Error(
      'dev-delivery-production-refused: node profile declares environment=production; pass --allow-production alongside --confirm only for an inner node',
    );
  }
  return { zone, environment: profile?.environment ?? null };
}
