import { describe, expect, test } from 'bun:test';
import { readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  readEnvironmentFile,
  readEnvironmentText,
} from '../src/engine/environment-file-reading.ts';

const tempRoot = temporaryRoots();
const scratchPrefix = 'devkit-environment-text';

async function scratchDirectories(): Promise<string[]> {
  return (await readdir(os.tmpdir())).filter((name) => name.startsWith(scratchPrefix));
}

describe('the private file and payloads are read through stitchkit/env/file', () => {
  test('readEnvironmentFile uses readEnvFile by path and readEnvironmentText parses in memory without a temporary file', async () => {
    const root = await tempRoot('env-file-reading-');
    const file = path.join(root, 'app.env');
    await writeFile(file, "PASSWORD='ab#cd'\nPORT=3000\n");

    expect(readEnvironmentFile(file, 'app.env')).toEqual({
      PASSWORD: 'ab#cd',
      PORT: '3000',
    });

    const before = await scratchDirectories();
    const parsed = readEnvironmentText(
      new TextEncoder().encode("\uFEFFTOKEN=one\nPASSWORD='x#y'\n"),
      'install payload',
    );
    const after = await scratchDirectories();
    expect(parsed).toEqual({ TOKEN: 'one', PASSWORD: 'x#y' });
    expect(after).toEqual(before);

    await writeFile(file, 'PASSWORD=ab#cd\n');
    const refusal = (() => {
      try {
        readEnvironmentFile(file, 'app.env');
        return 'read';
      } catch (error) {
        return String(error);
      }
    })();
    expect(refusal).toContain('environment-content-syntax-error: app.env line 1:');
    expect(refusal).not.toContain('ab#cd');
  });

  test('a refused payload is reported by DevKit codes, source and line, never by value', () => {
    const read = (text: string | Uint8Array) => {
      try {
        readEnvironmentText(
          typeof text === 'string' ? new TextEncoder().encode(text) : text,
          'install payload',
        );
        return 'read';
      } catch (error) {
        return String(error);
      }
    };

    const syntax = read('A=1\nPASSWORD=ab#cd\n');
    expect(syntax).toContain('environment-content-syntax-error: install payload line 2:');
    expect(syntax).not.toContain('ab#cd');
    expect(read(new Uint8Array([0x41, 0x3d, 0xff]))).toContain(
      'environment-content-invalid-encoding: install payload is not valid UTF-8',
    );
    expect(read(`A=${'x'.repeat(256 * 1024)}\n`)).toContain(
      'environment-content-too-large: install payload is larger than 256 KiB',
    );
    expect(read('A=one\0two\n')).toContain(
      'environment-content-invalid-encoding: install payload contains NUL byte in A',
    );
  });
});
