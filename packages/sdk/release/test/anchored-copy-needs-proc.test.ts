import { expect, test } from 'bun:test';
import { assertAnchoredCopySupported } from '../src/engine/stages/prepare-tree.ts';

/*
 * Copying a reused output is anchored to an open directory descriptor through /proc/self/fd, so a path
 * swapped for a link between two steps cannot redirect the copy. macOS has no such namespace; the copy
 * there used to fail on the first path with a missing file under /proc, which names no cause. It is
 * refused by name, before the first byte, and never attempted through paths that could be swapped.
 */
test('is refused by name where /proc/self/fd does not exist, and allowed where it does', () => {
  expect(() => assertAnchoredCopySupported('darwin')).toThrow(
    /^reused-output-copy-unsupported-platform: .*darwin does not have; release the changed components with a full plan/,
  );
  expect(() => assertAnchoredCopySupported('win32')).toThrow(
    'reused-output-copy-unsupported-platform',
  );
  expect(() => assertAnchoredCopySupported('linux')).not.toThrow();
});
