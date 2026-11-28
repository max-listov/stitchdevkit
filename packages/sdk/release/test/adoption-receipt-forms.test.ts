import { describe, expect, test } from 'bun:test';
import { ConsumerReceiptSchema } from 'stitchdevkit';
import type { z } from 'zod';

/**
 * The release reads a consumer receipt at two commits: the one production runs and the one being
 * released. Only the current layout is read. A commit of an earlier layout names nothing the engine
 * can compare, and the release it belongs to is a product release (`suite-adoption-rename.test.ts`).
 */
describe('the receipt form the release reads', () => {
  test('reads the current layout and leaves it alone', () => {
    const current: z.output<typeof ConsumerReceiptSchema> = {
      schemaVersion: 6,
      release: { version: '0.227.0', signature: 'x', extra: { kept: true } },
      archive: '.devkit/archives/stitchdevkit-0.227.0.tgz',
      packageFiles: ['package.json', 'scripts/release/package.json'],
      runtimeGraphDigest: null,
    };
    /* The record is stored as written: a field a later producer adds still verifies. */
    expect(ConsumerReceiptSchema.parse(current)).toEqual(current);
  });

  test('refuses a shape that names no archive, and a layout that is not this one', () => {
    expect(() =>
      ConsumerReceiptSchema.parse({ schemaVersion: 6, release: {}, packageFiles: ['a'] }),
    ).toThrow();
    for (const schemaVersion of [4, 5, 7])
      expect(() => ConsumerReceiptSchema.parse({ schemaVersion })).toThrow();
  });
});
