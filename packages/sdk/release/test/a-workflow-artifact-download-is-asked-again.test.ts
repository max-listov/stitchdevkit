import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  answeredCommands,
  stageContext,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import type { LibraryReleaseDeclaration } from '../src/library/contract.ts';
import { runLibraryStage } from '../src/library/release.ts';
import type { verifyTrustedNpmPackages } from '../src/npm/verify.ts';
import {
  ARCHIVES,
  checkout,
  declaration,
  REPOSITORY,
  VERSION,
} from './fixtures/library-declaration.ts';

/*
 * `gh run download` is a read: asking again after the forge did not answer changes nothing on the
 * forge. It is asked again the way every other idempotent `gh` read of a release is (three
 * attempts), but it cannot simply be repeated: `gh` 2.106.1 refuses to extract over a file a cut
 * attempt left (`error extracting "SHA256SUMS": openat SHA256SUMS: file exists`, measured against
 * a real artifact) and has no `--clobber`. So each attempt downloads into a directory of its own.
 */

const SHA = 'c'.repeat(40);
const RUN = 71;
/** One successful run of the npm workflow per tag the declaration publishes. */
const RUNS = JSON.stringify({
  total_count: 2,
  workflow_runs: ['v1.2.0', 'tools-v0.4.0'].map((branch, index) => ({
    id: RUN + index,
    head_sha: SHA,
    head_branch: branch,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
  })),
});
const CUT =
  'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com';

const builtByWorkflow: LibraryReleaseDeclaration = {
  ...declaration(),
  candidate: { branchPrefix: 'release/' },
  assets: {
    builtOn: 'workflow',
    signer: { kind: 'none' },
    archives: { kind: 'workflow-artifact', name: 'packages' },
  },
  githubRelease: { order: 'npm-first' },
  npm: { kind: 'tag-push', workflow: 'release.yml' },
};

const npmServesAll: typeof verifyTrustedNpmPackages = async (input) =>
  input.packages.map((item) => ({
    name: item.name,
    version: item.version,
    integrity: `sha512-${item.name}`,
    sha512: 'ff',
    invocationId: 'https://example.invalid/runs/1/attempts/1',
    attestationUrl: 'https://example.invalid/attestations',
    repository: REPOSITORY,
    workflowPath: '.github/workflows/release.yml',
    workflowRef: `refs/tags/${input.source.tag}`,
    sha: SHA,
  }));

/** A forge whose first `gh run download` is cut after one file, and which refuses to extract over a file as `gh` does. */
function forgeCutOnce(cuts: number) {
  let downloads = 0;
  return answeredCommands((argv) => {
    if (startsWith(argv, 'git', 'rev-parse')) return { stdout: SHA };
    if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/actions/workflows/'))
      return { stdout: RUNS };
    if (startsWith(argv, 'gh', 'run', 'download')) {
      downloads += 1;
      const directory = argv[argv.indexOf('--dir') + 1] ?? '';
      mkdirSync(directory, { recursive: true });
      const first = ARCHIVES[0] ?? '';
      if (existsSync(path.join(directory, first)))
        return {
          exitCode: 1,
          stderr: `error downloading packages: error extracting zip archive: error extracting "${first}": openat ${first}: file exists`,
        };
      writeFileSync(path.join(directory, first), first);
      if (downloads <= cuts) return { exitCode: 1, stderr: CUT };
      for (const name of ARCHIVES.slice(1))
        writeFileSync(path.join(directory, name), name);
    }
    return undefined;
  });
}

const downloads = (asked: string[][]) =>
  asked.filter((argv) => startsWith(argv, 'gh', 'run', 'download'));

test('a cut artifact download is asked again into a directory of its own, and the archives are where verify reads them', async () => {
  const root = await checkout();
  const forge = forgeCutOnce(1);
  const said: string[] = [];
  await runLibraryStage(
    builtByWorkflow,
    { ...stageContext(root, forge.commands, VERSION), say: (line) => said.push(line) },
    'verify',
    { verifyNpm: npmServesAll },
  );
  const asked = downloads(forge.asked);
  expect(asked.length).toBeGreaterThanOrEqual(2);
  expect(
    said.filter(
      (line) =>
        line.includes('the forge did not answer') && line.includes('gh run download'),
    ),
  ).toHaveLength(1);
  /* Every attempt was told a directory nobody had written to. */
  const directories = asked.map((argv) => argv[argv.indexOf('--dir') + 1]);
  expect(new Set(directories.slice(0, 2)).size).toBe(2);
});

test('a download the forge keeps cutting is refused after three attempts, naming the forge', async () => {
  const root = await checkout();
  const forge = forgeCutOnce(3);
  await expect(
    runLibraryStage(
      builtByWorkflow,
      stageContext(root, forge.commands, VERSION),
      'verify',
      {
        verifyNpm: npmServesAll,
      },
    ),
  ).rejects.toThrow('error connecting to api.github.com');
  expect(downloads(forge.asked)).toHaveLength(3);
});

test('a refusal that is not the forge failing to answer is not asked again', async () => {
  const root = await checkout();
  const forge = answeredCommands((argv) => {
    if (startsWith(argv, 'git', 'rev-parse')) return { stdout: SHA };
    if (startsWith(argv, 'gh', 'api')) return { stdout: RUNS };
    if (startsWith(argv, 'gh', 'run', 'download'))
      return {
        exitCode: 1,
        stderr: 'no artifact matches any of the names or patterns provided',
      };
    return undefined;
  });
  await expect(
    runLibraryStage(
      builtByWorkflow,
      stageContext(root, forge.commands, VERSION),
      'verify',
      {
        verifyNpm: npmServesAll,
      },
    ),
  ).rejects.toThrow('no artifact matches');
  expect(downloads(forge.asked)).toHaveLength(1);
});
