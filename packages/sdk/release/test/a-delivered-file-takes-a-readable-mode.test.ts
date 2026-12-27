import { expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { artifactFileMode, placeArtifactFile } from '../src/engine/artifact-file-mode.ts';

/*
 * What a file of a portable artifact becomes in the release, whatever file creation mask the
 * machine that built it had: readable, and executable when it was built executable. These hold in
 * every lane; the native lane proves the same on a unit that runs as another account.
 */

const roots = temporaryRoots();

test('a delivered mode keeps only whether the file is executable', () => {
  expect(artifactFileMode(0o100600)).toBe(0o644);
  expect(artifactFileMode(0o100640)).toBe(0o644);
  expect(artifactFileMode(0o100444)).toBe(0o644);
  expect(artifactFileMode(0o100700)).toBe(0o755);
  expect(artifactFileMode(0o100100)).toBe(0o755);
  /* setuid, setgid and sticky do not travel. */
  expect(artifactFileMode(0o104755)).toBe(0o755);
  expect(artifactFileMode(0o102600)).toBe(0o644);
});

const placements: { from: 'delivered' | 'held'; share: boolean }[] = [
  { from: 'delivered', share: false },
  { from: 'held', share: false },
  { from: 'held', share: true },
];
for (const { from, share } of placements) {
  test(`a ${from} file placed ${share ? 'by a link' : 'by a copy'} is readable whatever mode it came with`, async () => {
    const root = await roots('artifact-mode-');
    const cases = [
      { name: 'private.js', mode: 0o600, expected: 0o644 },
      { name: 'run.sh', mode: 0o700, expected: 0o755 },
    ];
    for (const { name, mode, expected } of cases) {
      const source = path.join(root, `source-${name}`);
      await writeFileExactMode(source, 'bytes\n', { mode });
      const destination = path.join(root, `placed-${name}`);
      await placeArtifactFile({ path: name, from, file: source }, destination, share);
      expect(((await stat(destination)).mode & 0o7777).toString(8)).toBe(
        expected.toString(8),
      );
    }
  });
}
