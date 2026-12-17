import { expect } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdHostDriver } from '../src/adapters/systemd-host-driver.ts';
import { writeEnvFileAtomic } from '../src/cli/env-file.ts';
import { readEnvironmentFile } from '../src/engine/environment-file-reading.ts';
import { environmentReadDifferently } from '../src/engine/private-environment-admission.ts';

/*
 * A unit loads the deployment's private file by `EnvironmentFile=`, and systemd reads it by its
 * own grammar while the application reads the same file by `stitchkit/env/file`. These tests ask
 * the real systemd, through the driver's own question, which lines the two read otherwise, and
 * which source of a unit's environment wins when two name one variable.
 */

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemd-run')),
);
const tempRoot = temporaryRoots();

async function environmentFile(
  root: string,
  name: string,
  text: string,
): Promise<string> {
  const file = path.join(root, name);
  await writeFile(file, text);
  await chmod(file, 0o600);
  return file;
}

nativeTest(
  'systemd reads lines the application grammar accepts otherwise, and the comparison names each of them',
  async () => {
    const root = await tempRoot('systemd-env-grammar-');
    await chmod(root, 0o755);
    const file = await environmentFile(
      root,
      'divergent.env',
      [
        'A=a\\b',
        'B=value # note',
        'C="one\\ntwo"',
        'export D=dval',
        'M=a\\\\b',
        'E = spaced',
        `S='single # kept $HOME "x" \\n'`,
        'L=',
        '',
      ].join('\n'),
    );
    const driver = createSystemdHostDriver();
    if (!driver.readEnvironmentFile) throw new Error('the host driver asks systemd');

    const application = readEnvironmentFile(file);
    const systemd = await driver.readEnvironmentFile(file);

    expect(application).toEqual({
      A: 'a\\b',
      B: 'value',
      C: 'one\ntwo',
      D: 'dval',
      M: 'a\\\\b',
      E: 'spaced',
      S: 'single # kept $HOME "x" \\n',
      L: '',
    });
    expect(environmentReadDifferently(application, systemd)).toEqual([
      'A',
      'B',
      'C',
      'D',
      'M',
    ]);
    expect(systemd.E).toBe('spaced');
    expect(systemd.S).toBe('single # kept $HOME "x" \\n');
  },
  60_000,
);

nativeTest(
  'every value devkit env writes reaches the process as the application reads it',
  async () => {
    const root = await tempRoot('systemd-env-serializer-');
    await chmod(root, 0o755);
    const file = path.join(root, 'written.env');
    const values = {
      BARE: 'plain-value_1.2:3@host/path+x',
      HASH: 'ab#cd',
      SPACED: '  padded value  ',
      BACKSLASH: 'a\\b\\\\c',
      DOLLAR: 'cost $HOME $\u007BX} `cmd`',
      DOUBLE_QUOTE: 'say "hi"',
      SINGLE_QUOTE: "it's",
      MULTILINE: 'line one\nline two',
      EMPTY: '',
    };
    await writeEnvFileAtomic(file, values);
    const driver = createSystemdHostDriver();
    if (!driver.readEnvironmentFile) throw new Error('the host driver asks systemd');

    const application = readEnvironmentFile(file);
    expect(application).toEqual(values);
    expect(
      environmentReadDifferently(application, await driver.readEnvironmentFile(file)),
    ).toEqual([]);
  },
  60_000,
);

nativeTest(
  'a later EnvironmentFile= wins over an earlier one and any file wins over Environment=',
  async () => {
    const root = await tempRoot('systemd-env-precedence-');
    await chmod(root, 0o755);
    const project = await environmentFile(
      root,
      'project.env',
      'PORT=1111\nDEVKIT_RELEASE_SHA=from-the-private-file\nOWN=project\n',
    );
    const binding = await environmentFile(root, 'binding.environment', 'PORT=2222\n');
    const output = await requireProcess(
      [
        'systemd-run',
        '--quiet',
        '--collect',
        '--wait',
        '--pipe',
        `--property=EnvironmentFile=${project}`,
        `--property=EnvironmentFile=${binding}`,
        '--property=Environment=PORT=3333 DEVKIT_RELEASE_SHA=from-the-engine',
        '--property=DynamicUser=yes',
        '/usr/bin/env',
        '-0',
      ],
      '/',
    );
    const environment = Object.fromEntries(
      output
        .split('\0')
        .filter((entry) => entry.includes('='))
        .map((entry) => [
          entry.slice(0, entry.indexOf('=')),
          entry.slice(entry.indexOf('=') + 1),
        ]),
    );
    /* The node's binding file comes after the project's file, so the issued port is the one kept. */
    expect(environment.PORT).toBe('2222');
    /*
     * A name the engine sets only by `Environment=` loses to the private file: this is why the
     * file may not set one (`ENGINE_RESERVED_ENVIRONMENT_NAMES`).
     */
    expect(environment.DEVKIT_RELEASE_SHA).toBe('from-the-private-file');
    expect(environment.OWN).toBe('project');
  },
  60_000,
);
