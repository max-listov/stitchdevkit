import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EnvError } from 'stitchkit/env';
import { readEnvFile } from 'stitchkit/env/file';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  environmentReading,
  type FileReadingEnvFile,
  type TextReadingEnvFile,
} from '../src/engine/environment-file-reading.ts';

/*
 * A consumer that previews a StitchKit pins every copy in its install root to it, DevKit's own
 * included, and the release engine is bundled against the application's StitchKit. From 0.146.0
 * `readEnvFile` takes the path and options apart and answers `{ values }`, and `parseEnvFileText`
 * reads text; DevKit read the private file with the earlier object form, and on the later StitchKit
 * the runtime admission of every release failed with a TypeError about the `path` property.
 *
 * The later module is stood in for here by its shape: the test proves which calls DevKit makes of
 * each, and the grammar behind them stays StitchKit's own (the pinned one reads the file).
 */

const tempRoot = temporaryRoots();
const pinnedModule: FileReadingEnvFile = { readEnvFile };

/** `stitchkit/env/file` as 0.146.0 shapes it, reading by the pinned grammar underneath. */
function laterEnvFile(): TextReadingEnvFile & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    readEnvFile(file, options) {
      if (typeof file !== 'string')
        throw new TypeError('The "path" property must be of type string, got object');
      calls.push(`readEnvFile ${options.required}`);
      return {
        values: pinnedModule.readEnvFile({ path: file, required: options.required }),
      };
    },
    parseEnvFileText(text, options) {
      calls.push(`parseEnvFileText ${options.source}`);
      const assignments: Record<string, string> = {};
      for (const [index, line] of text.split('\n').entries()) {
        if (line === '') continue;
        const [name, value] = line.split('=', 2);
        if (name === undefined || value === undefined || value.includes('#'))
          throw new EnvError([
            {
              reason: 'file-invalid',
              file: options.source,
              message: `line ${index + 1}: quote a value that contains #`,
            },
          ]);
        assignments[name] = value;
      }
      return assignments;
    },
  };
}

describe('the private file is read by either shape of stitchkit/env/file', () => {
  test('the later shape is asked for the file by path, and for a payload as text with no file', async () => {
    const root = await tempRoot('either-env-file-');
    const file = path.join(root, 'app.env');
    await writeFile(file, "PASSWORD='ab#cd'\nPORT=3000\n");
    const later = laterEnvFile();
    const reading = environmentReading(later);

    expect(reading.readEnvironmentFile(file, 'app.env')).toEqual({
      PASSWORD: 'ab#cd',
      PORT: '3000',
    });
    expect(
      await reading.readEnvironmentText(
        new TextEncoder().encode('TOKEN=one\n'),
        'install payload',
      ),
    ).toEqual({ TOKEN: 'one' });
    expect(later.calls).toEqual(['readEnvFile true', 'parseEnvFileText install payload']);
  });

  test('a payload the later shape refuses is refused by DevKit codes, by line and never by value', async () => {
    const reading = environmentReading(laterEnvFile());
    const read = (text: string | Uint8Array) =>
      reading
        .readEnvironmentText(
          typeof text === 'string' ? new TextEncoder().encode(text) : text,
          'install payload',
        )
        .then(
          () => 'read',
          (error: unknown) => String(error),
        );

    const syntax = await read('A=1\nPASSWORD=ab#cd\n');
    expect(syntax).toContain(
      'environment-content-syntax-error: install payload line 2: quote a value that contains #',
    );
    expect(syntax).not.toContain('ab#cd');
    expect(await read(new Uint8Array([0x41, 0x3d, 0xff]))).toContain(
      'environment-content-invalid-encoding: install payload is not valid UTF-8',
    );
    expect(await read(`A=${'x'.repeat(256 * 1024)}\n`)).toContain(
      'environment-content-too-large: install payload is larger than 256 KiB',
    );
    expect(await read('A=one\0two\n')).toContain(
      'environment-content-invalid-encoding: install payload contains NUL byte in A',
    );
  });

  test('the pinned shape still reads the file and a payload through one', async () => {
    const root = await tempRoot('either-env-file-');
    const file = path.join(root, 'app.env');
    await writeFile(file, "PASSWORD='ab#cd'\n");
    const reading = environmentReading(pinnedModule);

    expect(reading.readEnvironmentFile(file)).toEqual({ PASSWORD: 'ab#cd' });
    expect(
      await reading.readEnvironmentText(
        new TextEncoder().encode('TOKEN=one\n'),
        'payload',
      ),
    ).toEqual({ TOKEN: 'one' });
    await writeFile(file, 'PASSWORD=ab#cd\n');
    expect(() => reading.readEnvironmentFile(file, 'app.env')).toThrow(
      'environment-content-syntax-error: app.env line 1:',
    );
  });
});
