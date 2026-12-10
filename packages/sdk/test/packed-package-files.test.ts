import { expect, test } from 'bun:test';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import metadata from '../package.json';
import { packDevkitArtifact } from './fixtures/packed-devkit.ts';

const tempRoot = temporaryRoots();

/** Directories the packer writes itself, beside the ones `files` declares. */
const GENERATED = ['lib', 'types'];
/** Files the packer adds on its own: the manifest it rewrites and the documents named like a readme. */
const AUTOMATIC = ['package.json', 'README.md'];

/** Archive members that neither `files` nor the packer accounts for. */
function unaccounted(members: readonly string[]): string[] {
  const declared = metadata.files;
  const roots = new Set([
    ...declared.map((entry) => entry.split('/')[0]),
    ...GENERATED,
    ...AUTOMATIC,
  ]);
  return members.filter((member) => {
    const [top = ''] = member.split('/');
    if (!roots.has(top)) return true;
    if (GENERATED.includes(top) || AUTOMATIC.includes(member)) return false;
    return !declared.some((entry) => member === entry || member.startsWith(`${entry}/`));
  });
}

test('the archive carries the declared files, one changelog and nothing the package does not declare', async () => {
  const root = await tempRoot('packed-package-files-');
  const artifact = await packDevkitArtifact(root);
  const listing = await requireProcess(['tar', '-tzf', artifact.archivePath], root);
  const members = listing
    .split('\n')
    .map((member) => member.replace(/^package\//, ''))
    .filter((member) => member !== '' && !member.endsWith('/'));

  expect(members.filter((member) => member.endsWith('CHANGELOG.md'))).toEqual([
    'CHANGELOG.md',
  ]);
  /* consumer-update reads what changes for a consumer from the target package's own register. */
  expect(members).toContain('CONSUMER_BREAKING_CHANGES.md');
  // Every declared path is really there, a directory by at least one member.
  for (const entry of metadata.files)
    expect([
      entry,
      members.some((member) => member === entry || member.startsWith(`${entry}/`)),
    ]).toEqual([entry, true]);
  expect(unaccounted(members)).toEqual([]);
  /* The traffic switch ships as its own release asset: neither its Go source nor a binary is packed. */
  expect(
    members.filter(
      (member) => member.endsWith('.go') || /(?:^|\/)devkit-switch(?:-|$)/.test(member),
    ),
  ).toEqual([]);

  // The check can fail: a listing with a stray module changelog names it.
  expect(unaccounted([...members, 'quality/CHANGELOG.md', 'notes.txt'])).toEqual([
    'quality/CHANGELOG.md',
    'notes.txt',
  ]);
  expect(path.basename(artifact.archivePath)).toBe(
    `stitchdevkit-${metadata.version}.tgz`,
  );
}, 120_000);
