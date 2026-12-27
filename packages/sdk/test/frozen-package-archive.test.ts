import { expect, test } from 'bun:test';
import {
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { runFiniteCommand, TAR_ENVIRONMENT, TAR_EXECUTABLE } from '../src/command.ts';
import { extractTargetUpdater } from '../src/consumer-update/bootstrap.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { extractFrozenPackageArchive } from '../src/frozen-package-archive.ts';
import { SuiteVerificationResultSchema } from '../src/suite.ts';

const temporary = temporaryRoots();

const MANIFEST = JSON.stringify({
  name: 'stitchdevkit',
  version: '9.9.9',
  bin: {},
  entrypoints: { update: './update.js' },
});

/** A package archive whose `update.js` prints `output`; `tarArguments` change how it is stored. */
async function archive(
  root: string,
  name: string,
  output: string,
  options: {
    tarArguments?: string[];
    prepare?: (payload: string) => Promise<void>;
  } = {},
): Promise<string> {
  const payload = path.join(root, name);
  await mkdir(path.join(payload, 'package'), { recursive: true });
  await writeFile(path.join(payload, 'package/package.json'), MANIFEST);
  await writeFile(
    path.join(payload, 'package/update.js'),
    `console.log(${JSON.stringify(output)});\n`,
  );
  await options.prepare?.(payload);
  const file = path.join(root, `${name}.tgz`);
  await requireProcess(
    [
      TAR_EXECUTABLE,
      '-czf',
      file,
      ...(options.tarArguments ?? []),
      '-C',
      payload,
      'package',
    ],
    root,
    { environment: TAR_ENVIRONMENT },
  );
  return file;
}

test('the archive is executed from a private verified copy after the shared input is replaced', async () => {
  const root = await temporary('frozen-archive-freeze-');
  const source = await archive(root, 'verified', 'verified updater');
  const replacement = await archive(root, 'replacement', 'unverified updater');
  const expected = await fileSha256(source);
  const members = sha256Hex(Bun.gunzipSync(await Bun.file(source).bytes()));
  const commands: string[] = [];
  const frozen = await extractFrozenPackageArchive(
    { archivePath: source, expectedSha256: expected, scratchBase: root },
    async (spec) => {
      const copy = spec.argv[2];
      if (!copy) throw new Error('Archive command has no input');
      commands.push(spec.argv[1] ?? '');
      expect(path.dirname(path.dirname(copy))).toBe(root);
      expect(copy).not.toBe(source);
      expect((await stat(copy)).mode & 0o777).toBe(0o600);
      expect(await fileSha256(copy)).toBe(members);
      // Deterministically replace the public input after the checksum, before every tar read.
      await copyFile(replacement, source);
      return await runFiniteCommand(spec);
    },
  );
  try {
    expect(commands).toEqual(['-tf', '-tvf', '-xf']);
    expect(path.dirname(frozen.scratch.root)).toBe(root);
    expect((await stat(frozen.scratch.root)).mode & 0o777).toBe(0o700);
    const updater = path.join(frozen.root, 'update.js');
    expect(await readFile(updater, 'utf8')).toContain('verified updater');
    expect(await requireProcess([process.execPath, '--no-install', updater], root)).toBe(
      'verified updater',
    );
    expect(
      (await readdir(frozen.scratch.root)).filter((name) => name.startsWith('approved')),
    ).toEqual([]);
  } finally {
    await frozen.scratch.release();
  }
});

test('bytes that differ from the approved digest refuse before any member is read', async () => {
  const root = await temporary('frozen-archive-corrupt-');
  const source = await archive(root, 'verified', 'verified updater');
  const expected = await fileSha256(source);
  await copyFile(await archive(root, 'replacement', 'unverified updater'), source);
  let commands = 0;
  await expect(
    extractFrozenPackageArchive(
      { archivePath: source, expectedSha256: expected, scratchBase: root },
      async (spec) => {
        commands++;
        return await runFiniteCommand(spec);
      },
    ),
  ).rejects.toThrow('devkit-frozen-archive-digest-mismatch: verified.tgz');
  expect(commands).toBe(0);
});

const HOSTILE: Array<[string, string, Parameters<typeof archive>[3]]> = [
  [
    'a member that climbs out of the package',
    'archive-path-invalid',
    { tarArguments: ['--transform', 's,^package/update.js$,package/../evil,'] },
  ],
  [
    'a member with an absolute name',
    'archive-path-invalid',
    { tarArguments: ['-P', '--transform', 's,^package/update.js$,/tmp/evil,'] },
  ],
  [
    'a symbolic link',
    'archive-entry-not-regular',
    {
      prepare: (payload) => symlink('/etc/hostname', path.join(payload, 'package/link')),
    },
  ],
  [
    'a hard link',
    'archive-entry-not-regular',
    {
      prepare: (payload) =>
        link(path.join(payload, 'package/update.js'), path.join(payload, 'package/hard')),
    },
  ],
  [
    'a bundled node_modules',
    'archive-contains-node-modules',
    {
      prepare: async (payload) => {
        await mkdir(path.join(payload, 'package/node_modules'));
      },
    },
  ],
];

for (const [name, code, options] of HOSTILE) {
  test(`${name} refuses the archive for the contract and for the updater bootstrap alike`, async () => {
    const root = await temporary('frozen-archive-hostile-');
    const file = await archive(root, 'hostile', 'hostile updater', options);
    const sha256 = await fileSha256(file);
    await expect(
      extractFrozenPackageArchive({ archivePath: file, expectedSha256: sha256 }),
    ).rejects.toThrow(`devkit-frozen-${code}`);
    const suite = SuiteVerificationResultSchema.parse({
      schemaVersion: 1,
      version: '9.9.9',
      sourceSha: 'a'.repeat(40),
      suiteDigest: 'b'.repeat(64),
      packages: [
        {
          name: 'stitchdevkit',
          version: '9.9.9',
          archive: path.basename(file),
          manifest: `${path.basename(file)}.manifest.json`,
          sha256,
          manifestSha256: 'd'.repeat(64),
        },
      ],
    });
    await expect(extractTargetUpdater({ staging: root, suite })).rejects.toThrow(
      `devkit-frozen-${code}`,
    );
  });
}

test('a repeated member name refuses the archive', async () => {
  const root = await temporary('frozen-archive-duplicate-');
  const payload = path.join(root, 'duplicate');
  await mkdir(path.join(payload, 'package'), { recursive: true });
  await writeFile(path.join(payload, 'package/package.json'), MANIFEST);
  const plain = path.join(root, 'duplicate.tar');
  await requireProcess([TAR_EXECUTABLE, '-cf', plain, '-C', payload, 'package'], root, {
    environment: TAR_ENVIRONMENT,
  });
  await requireProcess(
    [TAR_EXECUTABLE, '-rf', plain, '-C', payload, 'package/package.json'],
    root,
    { environment: TAR_ENVIRONMENT },
  );
  const file = path.join(root, 'duplicate.tgz');
  await requireProcess(['sh', '-c', `gzip -c ${plain} > ${file}`], root);
  await expect(
    extractFrozenPackageArchive({
      archivePath: file,
      expectedSha256: await fileSha256(file),
    }),
  ).rejects.toThrow('devkit-frozen-archive-path-invalid');
});
