import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runPackagedCommand } from './packaged-command.ts';

/** A single archive install and its public-entry probe each have a finite deadline. */
const CONSUMER_COMMAND_TIMEOUT_MS = 5 * 60_000;

/**
 * A fresh consumer installs one archive. Every main entry and the MCP leaf work
 * before any application dependency or explicit Wire interoperability fixture.
 */
const PROBE = `
import * as distribution from 'stitchdevkit';
import { defineReleaseProject, RuntimeRepositorySchema } from 'stitchdevkit/release';
import { createApplicationStatePublisher } from 'stitchdevkit/runtime';
import { evaluateQuality } from 'stitchdevkit/quality';
import * as mcp from 'stitchdevkit/release/probes/mcp';
if (Object.keys(distribution).length === 0 || typeof createApplicationStatePublisher !== 'function' || typeof evaluateQuality !== 'function' || Object.keys(mcp).length === 0) throw new Error('Single archive omitted a public entry');
if (typeof defineReleaseProject !== 'function') throw new Error('Release main entry has no project API');
RuntimeRepositorySchema.parse({ identity: { repositoryId: 'example/product', project: 'product' }, root: '/checkout', matchesDeclaration: null });
if (RuntimeRepositorySchema.safeParse({ identity: { repositoryId: 'example/product', project: 'wrong/key' }, root: '/checkout', matchesDeclaration: null }).success) throw new Error('Portable passport identity accepted a repository key as a product');
for (const retired of ['@stitchdevkit/dist', '@stitchdevkit/release', '@stitchdevkit/quality', '@stitchdevkit/shared', 'stitchdevkit/release/runtime']) {
 let resolved = false;
 try { Bun.resolveSync(retired, process.cwd()); resolved = true; } catch { /* expected: withdrawn package identity or alias has no export */ }
 if (resolved) throw new Error('Retired package or runtime alias still resolves: '+retired);
}
const metadata=await Bun.file('package.json').json();
if (JSON.stringify(Object.keys(metadata.dependencies))!==JSON.stringify(['stitchdevkit'])) throw new Error('Core proof installed additional dependencies');
`;

export async function runPackagedSingleArtifactSmoke(input: {
  consumerRoot: string;
  archivePath: string;
}): Promise<void> {
  await mkdir(input.consumerRoot, { recursive: true });
  await writeFile(
    path.join(input.consumerRoot, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: {
        stitchdevkit: `file:${input.archivePath}`,
      },
    }),
  );
  await writeFile(path.join(input.consumerRoot, 'probe.ts'), PROBE);
  const probes: [string, ...string[]][] = [
    ['bun', 'install', '--ignore-scripts', '--prefer-offline'],
    ['bun', 'probe.ts'],
  ];
  for (const argv of probes) {
    const outcome = await runPackagedCommand(
      argv,
      input.consumerRoot,
      CONSUMER_COMMAND_TIMEOUT_MS,
    );
    if (outcome.exitCode !== 0)
      throw new Error(
        `Single DevKit artifact: ${argv.join(' ')} failed (${outcome.exitCode}): ${outcome.stderr}`,
      );
  }
}
