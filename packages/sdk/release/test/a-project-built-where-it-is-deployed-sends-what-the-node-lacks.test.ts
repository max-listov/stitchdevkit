import { expect, spyOn, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { deployProject } from '../src/runner/auto-deploy.ts';
import { DeployRequestSchema } from '../src/transports/schemas.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

/** Run a deploy and return what it printed about its delivery. */
async function deployed(
  host: Awaited<ReturnType<typeof createLoopbackDeployFixture>>,
): Promise<{ status: string; sha: string; delivery: string; transport: string }> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...data: unknown[]) => {
    lines.push(data.join(' '));
  });
  try {
    const result = await deployProject(
      host.config,
      DeployRequestSchema.parse({ mode: 'direct' }),
      host.executables,
    );
    return {
      status: result.status,
      sha: result.sha,
      delivery: lines.find((line) => line.startsWith('→ artifact delivery:')) ?? '',
      transport: lines.find((line) => line.startsWith('→ transport ')) ?? '',
    };
  } finally {
    log.mockRestore();
  }
}

/*
 * The whole path of a project that is built where it is deployed, over a host that is this
 * machine: one deploy command checks the commit out clean, installs, builds and gates it here,
 * and the node — whose install and build throw if they ever run — receives the bytes. The second
 * release changes one file of five, and one file travels. The build writes the absolute path it ran
 * in into the site, as Astro hashes a component's path into an island's `uid`: built in the same
 * directory every time, that page is the same bytes and stays on the node.
 */
test('one deploy builds on the producer, and the next release sends only the file that changed', async () => {
  const host = await createLoopbackDeployFixture({
    producerBuild: true,
    supervisedProcesses: true,
  });
  const first = await deployed(host);
  expect(first.status).toBe('succeeded');
  expect(first.delivery).toBe(
    '→ artifact delivery: 5 of 5 files travel, 2.0 of 2.0 MB; the node holds none of them yet',
  );
  const current = path.join(host.runtimeRoot, 'current');
  expect(await readFile(path.join(current, 'site/a.txt'), 'utf8')).toBe('first page\n');
  expect((await readFile(path.join(current, 'site/big.bin'))).byteLength).toBe(2_000_000);
  /* The working tree was never built: the bytes came from the clean checkout of the commit. */
  expect(await readdir(host.projectRoot)).not.toContain('site');

  await writeFile(
    path.join(host.projectRoot, 'content/a.txt'),
    'first page, rewritten\n',
  );
  await git(host.projectRoot, 'commit', '-am', 'rewrite the first page');
  const second = await deployed(host);
  expect(second.status).toBe('succeeded');
  expect(second.delivery).toBe(
    `→ artifact delivery: 1 of 5 files travel, 0.0 of 2.0 MB; the node holds the rest in release ${first.sha}`,
  );
  expect(await readFile(path.join(current, 'site/a.txt'), 'utf8')).toBe(
    'first page, rewritten\n',
  );
  /* What did not travel is whole in the new release: taken from the one before and proven there. */
  expect(await readFile(path.join(current, 'site/b.txt'), 'utf8')).toBe('second page\n');
  expect((await readFile(path.join(current, 'site/big.bin'))).byteLength).toBe(2_000_000);
  expect(await readFile(path.join(current, 'build-output'), 'utf8')).toBe('built');
  expect(await readFile(path.join(current, 'site/built-at.txt'), 'utf8')).toContain(
    'devkit-producer-build-',
  );
  /*
   * The transport says where its time went, step by step, in the order the steps ran. The launcher's
   * files and the artifact's description go with the staging, as one stream through one connection.
   */
  expect(second.transport).toMatch(
    /^→ transport \d+\.\d s: node staging \d+\.\d s · artifact question \d+\.\d s · artifact stream \d+\.\d s · release control \d+\.\d s · launch \d+\.\d s · node release \d+\.\d s$/,
  );
}, 300_000);

/*
 * The same project with its media in Git LFS and only the pointers on this machine: the build
 * would copy three lines of text to the address of the media, and every page would still answer.
 * It is refused before anything is installed, and the refusal names the files and LFS.
 */
test('a commit whose media are Git LFS pointers is refused before it is built', async () => {
  const host = await createLoopbackDeployFixture({
    producerBuild: true,
    supervisedProcesses: true,
  });
  await writeFile(
    path.join(host.projectRoot, '.gitattributes'),
    'content/*.bin filter=lfs diff=lfs merge=lfs -text\n',
  );
  await writeFile(
    path.join(host.projectRoot, 'content/big.bin'),
    `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 2000000\n`,
  );
  /* Committed as the pointer it is, whatever filter this machine would otherwise apply. */
  await git(
    host.projectRoot,
    '-c',
    'filter.lfs.clean=cat',
    '-c',
    'filter.lfs.smudge=cat',
    '-c',
    'filter.lfs.process=',
    '-c',
    'filter.lfs.required=false',
    'add',
    '.gitattributes',
    'content/big.bin',
  );
  await git(host.projectRoot, 'commit', '-m', 'keep the media in LFS');
  await expect(deployed(host)).rejects.toThrow(
    'release-candidate-holds-lfs-pointers: 1 file(s)',
  );
  await expect(deployed(host)).rejects.toThrow('content/big.bin');
  /* Nothing reached the node: no release was laid down. */
  expect(
    await Bun.file(path.join(host.runtimeRoot, 'current', 'build-output')).exists(),
  ).toBe(false);
}, 300_000);

/*
 * A gate is a gate on the producer too: one that fails — a formatting check, say — stops the
 * release where the bytes are built, and nothing travels.
 */
test('a gate that fails on the producer stops the release before anything travels', async () => {
  const host = await createLoopbackDeployFixture({
    producerBuild: true,
    supervisedProcesses: true,
    failGate: true,
  });
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...data: unknown[]) => {
    lines.push(data.join(' '));
  });
  try {
    await expect(
      deployProject(
        host.config,
        DeployRequestSchema.parse({ mode: 'direct' }),
        host.executables,
      ),
    ).rejects.toThrow('Release gate wave 1 failed');
  } finally {
    log.mockRestore();
  }
  expect(lines.filter((line) => line.startsWith('→ artifact delivery:'))).toEqual([]);
  expect(await Bun.file(path.join(host.runtimeRoot, 'current')).exists()).toBe(false);
}, 300_000);

/*
 * A release of a commit the node already released, under another plan, is refused by the engine
 * as it resumes the sealed release (`candidate-composition-mismatch`). A site that asked for it with
 * `--force-full` first sent all 2,084 of its files, 352 MB in 54 s, to be refused. The node now
 * answers the question about the files it holds with that refusal, and nothing travels.
 */
test('a release the node sealed for another plan is refused before any file travels', async () => {
  const host = await createLoopbackDeployFixture({
    producerBuild: true,
    supervisedProcesses: true,
  });
  /* A served commit with a parent, as a site's is: a full release judges against it. */
  await writeFile(path.join(host.projectRoot, 'content/b.txt'), 'second page, again\n');
  await git(host.projectRoot, 'commit', '-am', 'rewrite the second page');
  expect((await deployed(host)).status).toBe('succeeded');
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...data: unknown[]) => {
    lines.push(data.join(' '));
  });
  try {
    await expect(
      deployProject(
        host.config,
        DeployRequestSchema.parse({ mode: 'direct', forceFull: true }),
        host.executables,
      ),
    ).rejects.toThrow('candidate-composition-mismatch');
  } finally {
    log.mockRestore();
  }
  expect(lines.filter((line) => line.startsWith('→ artifact delivery:'))).toEqual([]);
  expect(lines.find((line) => line.startsWith('→ transport '))).not.toContain(
    'artifact stream',
  );
}, 300_000);
