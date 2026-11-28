import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { recordGateFreshnessReceipt } from '../../src/gate-freshness.ts';

const tempRoot = temporaryRoots();

describe('what the gate freshness receipt cannot read, it names', () => {
  test('a file name that is not UTF-8 is named in the refusal', async () => {
    const root = await tempRoot('gate-freshness-not-utf8-');
    await requireProcess(['git', 'init', '-q', '-b', 'main'], root);
    await writeFile(path.join(root, 'plain.ts'), 'export const a = 1;\n');
    await writeFile(
      Buffer.concat([
        Buffer.from(`${root}/bad`),
        Buffer.from([0xff]),
        Buffer.from('.txt'),
      ]),
      'x\n',
    );
    await expect(
      recordGateFreshnessReceipt({
        root,
        environment: { XDG_STATE_HOME: await tempRoot('gate-freshness-state-') },
      }),
    ).rejects.toThrow(
      'source-path-not-utf8: bad\\xff.txt is not UTF-8; rename it or ignore it in Git',
    );
  });
});
