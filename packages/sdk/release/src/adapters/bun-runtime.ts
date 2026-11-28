import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { ReleaseRuntimeAdapter, RuntimeIdentity } from '../contract/adapters.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';

const BunRuntimeConfigSchema = z.object({
  packageFile: z.string().min(1),
  lockfile: z.string().min(1),
});

/** What a release asks of a project's manifest: the exact Bun it is installed and built with. */
export const BunPackageManifestSchema = z.object({
  packageManager: z.string().startsWith('bun@', 'packageManager must use bun@<version>'),
});

function declaredBunVersion(manifestText: string, packageFile: string): string {
  const manifest = BunPackageManifestSchema.safeParse(parseJsonOrNull(manifestText));
  if (!manifest.success)
    throw new Error(
      `${packageFile} must declare packageManager bun@<version>: ${manifest.error.issues[0]?.message ?? 'not JSON'}`,
    );
  return manifest.data.packageManager.slice(4);
}

async function inspectBunRuntime(
  root: string,
  packageFile: string,
  lockfile: string,
): Promise<RuntimeIdentity> {
  const version = declaredBunVersion(
    await readFile(path.join(root, packageFile), 'utf8'),
    packageFile,
  );
  const lock = await readFile(path.join(root, lockfile));
  return { name: 'bun', version, lockfileSha256: sha256Hex(lock) };
}

export function createBunRuntimeAdapter(input: {
  packageFile: string;
  lockfile: string;
}): ReleaseRuntimeAdapter {
  const config = BunRuntimeConfigSchema.parse(input);
  return {
    id: 'bun',
    treeFiles: [config.packageFile, config.lockfile],
    inspect: (root) => inspectBunRuntime(root, config.packageFile, config.lockfile),
    async assertCurrent(root) {
      const identity = await inspectBunRuntime(root, config.packageFile, config.lockfile);
      const actual = (
        await runStageCommand({
          command: 'bun',
          args: ['--version'],
          cwd: root,
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
        })
      ).stdout;
      if (actual !== identity.version) {
        throw new Error(`Bun version drift: expected ${identity.version}, got ${actual}`);
      }
      return identity;
    },
    node: {
      versionCommand: ['bun', '--version'],
      async declaredVersion(read) {
        const text = await read(config.packageFile);
        if (text === null)
          throw new Error(`${config.packageFile} is missing from the commit`);
        return declaredBunVersion(text, config.packageFile);
      },
      remediation: (version) =>
        `Install Bun ${version} as the bun the node's non-interactive shell finds on PATH (the one its release launcher runs), then retry; nothing was published or sent.`,
    },
  };
}
