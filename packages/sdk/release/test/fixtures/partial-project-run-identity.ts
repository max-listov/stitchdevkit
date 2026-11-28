import { mock } from 'bun:test';
import { writeFile } from 'node:fs/promises';

// Expose the truncate/write window of the non-atomic publisher deterministically.
mock.module('stitchdevkit', () => ({
  async writeFileExactMode(file: string, bytes: string, options: { mode: number }) {
    await writeFile(file, '', options);
    // sleeps: holds the truncate/write window of a non-atomic publisher open for a concurrent reader.
    await Bun.sleep(200);
    await writeFile(file, bytes, options);
  },
}));
