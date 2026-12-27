import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { commandText, runFiniteCommand } from '../packages/sdk/src/command.ts';
import { mkdirExactMode } from '../packages/sdk/src/exact-mode-directory.ts';
import { writeFileExactMode } from '../packages/sdk/src/exact-mode-file.ts';
import { withRunScratch } from '../packages/sdk/src/run-scratch.ts';
import { GitShaSchema, Sha256HexSchema } from '../packages/sdk/src/wire-primitives.ts';
import { inspectPublicationText } from './publication-privacy.ts';

const DEFAULT_PRIVATE_EVIDENCE_ROOT = '/var/lib/stitchdevkit/private-evidence';

const PrivateEvidenceCrosswalkSchema = z.strictObject({
  schema: z.literal('private-evidence-crosswalk/v1'),
  sourceHead: GitShaSchema,
  sourceRemoteSha256: Sha256HexSchema,
  records: z.array(
    z.object({
      sourcePath: z.string().min(1),
      sourceSha256: Sha256HexSchema,
      destinationRelativePath: z.string().min(1),
      destinationSha256: Sha256HexSchema,
      rules: z.array(z.string()).min(1),
    }),
  ),
  unsupportedPaths: z.array(z.string()),
});

/** A git query, an archive write or an extraction over the repository: each prints a line or nothing. */
const EVIDENCE_COMMAND_TIMEOUT_MS = 10 * 60_000;
const EVIDENCE_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

async function run(cwd: string, argv: readonly [string, ...string[]]): Promise<string> {
  const outcome = await runFiniteCommand({
    argv,
    cwd,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: EVIDENCE_OUTPUT_MAX_BYTES } },
    timeoutMs: EVIDENCE_COMMAND_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0)
    throw new Error(
      `${argv.join(' ')} failed: ${commandText(outcome, 'stderr', { trim: true })}`,
    );
  return commandText(outcome, 'stdout', { trim: true });
}

async function walk(root: string, relative = ''): Promise<string[]> {
  const output: string[] = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) output.push(...(await walk(root, child)));
    else if (entry.isFile()) output.push(child);
    else output.push(child);
  }
  return output.sort();
}

async function assertPrivateRoot(root: string): Promise<void> {
  await mkdirExactMode(root, { mode: 0o700, recursive: true });
  await chmod(root, 0o700);
  const [metadata, resolved] = await Promise.all([lstat(root), realpath(root)]);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    resolved !== root ||
    metadata.uid !== (process.getuid?.() ?? metadata.uid) ||
    (metadata.mode & 0o077) !== 0
  ) {
    throw new Error('Private evidence root must be canonical and owner-only');
  }
}

export async function preservePrivateEvidence(input: {
  repositoryRoot: string;
  privateRoot?: string;
}) {
  const privateRoot = input.privateRoot ?? DEFAULT_PRIVATE_EVIDENCE_ROOT;
  await assertPrivateRoot(privateRoot);
  return withRunScratch({ prefix: 'private-evidence' }, async (scratch) => {
    const temporary = scratch.root;
    const sourceHead = await run(input.repositoryRoot, ['git', 'rev-parse', 'HEAD']);
    const remote = await run(input.repositoryRoot, [
      'git',
      'config',
      '--get',
      'remote.origin.url',
    ]).catch(() => 'unconfigured');
    const archive = path.join(temporary, 'source.tar');
    await run(input.repositoryRoot, [
      'git',
      'archive',
      '--format=tar',
      '-o',
      archive,
      sourceHead,
    ]);
    const source = path.join(temporary, 'source');
    await mkdir(source);
    await run(temporary, ['tar', '-xf', archive, '-C', source]);

    const destination = path.join(privateRoot, sourceHead);
    await mkdirExactMode(destination, { mode: 0o700, recursive: true });
    const records = [];
    const unsupportedPaths: string[] = [];
    for (const relative of await walk(source)) {
      const bytes = await readFile(path.join(source, relative));
      /* A NUL byte makes a file binary; its name says nothing about whether it is text. */
      if (bytes.includes(0)) {
        unsupportedPaths.push(relative);
        continue;
      }
      const findings = inspectPublicationText(relative, bytes.toString('utf8'));
      if (findings.length === 0) continue;
      const target = path.join(destination, 'objects', relative);
      await mkdirExactMode(path.dirname(target), { mode: 0o700, recursive: true });
      await copyFile(path.join(source, relative), target, constants.COPYFILE_EXCL).catch(
        async (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        },
      );
      await chmod(target, 0o600);
      const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
      const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      const destinationBytes = await handle.readFile();
      await handle.close();
      const destinationSha256 = createHash('sha256')
        .update(destinationBytes)
        .digest('hex');
      if (destinationSha256 !== sourceSha256) {
        throw new Error(`Private evidence digest mismatch: ${relative}`);
      }
      records.push({
        sourcePath: relative,
        sourceSha256,
        destinationRelativePath: path.relative(privateRoot, target),
        destinationSha256,
        rules: [...new Set(findings.map((finding) => finding.rule))].sort(),
      });
    }
    const crosswalk = PrivateEvidenceCrosswalkSchema.parse({
      schema: 'private-evidence-crosswalk/v1',
      sourceHead,
      sourceRemoteSha256: createHash('sha256').update(remote).digest('hex'),
      records,
      unsupportedPaths,
    });
    const manifest = path.join(destination, 'crosswalk.json');
    await writeFileExactMode(manifest, `${JSON.stringify(crosswalk, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
      const existing = PrivateEvidenceCrosswalkSchema.parse(
        JSON.parse(await readFile(manifest, 'utf8')),
      );
      if (JSON.stringify(existing) !== JSON.stringify(crosswalk)) {
        throw new Error('Private evidence crosswalk already exists with different bytes');
      }
    });
    await chmod(manifest, 0o600);
    return crosswalk;
  });
}

if (import.meta.main) {
  const result = await preservePrivateEvidence({ repositoryRoot: process.cwd() });
  process.stdout.write(
    `${JSON.stringify({ sourceHead: result.sourceHead, records: result.records.length, unsupportedPaths: result.unsupportedPaths.length })}\n`,
  );
}
