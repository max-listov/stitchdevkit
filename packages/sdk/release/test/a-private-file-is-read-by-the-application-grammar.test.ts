import { describe, expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeEnvFileAtomic } from '../src/cli/env-file.ts';
import { readEnvironmentFile } from '../src/engine/environment-file-reading.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { createRevisionBoundSystemdUnit } from '../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  makeDependsOnProject,
  OrderedSystemdDriver,
  TARGET_SHA,
} from './fixtures/systemd-depends-on-fixture.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

describe('the node reads its private file by the application grammar', () => {
  test('a value with an unquoted # is refused before the release switches, by file and line and never by value', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    await writeFile(fixture.environmentFile, 'FIXTURE=true\nPASSWORD=ab#cd\n');

    const refusal = await runRelease(fixture.options).then(
      () => null,
      (error: unknown) => String(error),
    );

    expect(refusal).toContain(
      `environment-content-syntax-error: ${fixture.environmentFile} line 2: quote a value that contains #`,
    );
    expect(refusal).not.toContain('ab#cd');
    expect(refusal).not.toContain('#cd');
    expect(await pathExists(layout.currentLink)).toBeFalse();

    /* Control: the same value quoted is read whole, and the release switches. */
    await writeFile(fixture.environmentFile, "FIXTURE=true\nPASSWORD='ab#cd'\n");
    await runRelease(fixture.options);
    expect(await pathExists(layout.currentLink)).toBeTrue();
  }, 120_000);

  test('a value systemd reads otherwise than the application stops the release before the supervisor activates', async () => {
    const fixture = await createReleaseFixture();
    await writeFile(fixture.environmentFile, 'FIXTURE=true\nPASSWORD=a\\b\n');
    let activations = 0;
    const supervisor = fixture.project.processSupervisor;
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      processMode: 'supervisor',
      project: boundReleaseProject({
        ...fixture.project,
        processSupervisor: {
          ...supervisor,
          async activate(context, input) {
            activations += 1;
            return supervisor.activate(context, input);
          },
          /* systemd's own reading of `PASSWORD=a\b`: the backslash is an escape there. */
          async readEnvironmentFile() {
            return { FIXTURE: 'true', PASSWORD: 'ab' };
          },
        },
      }),
    });

    await expect(runRelease(options)).rejects.toThrow(
      `environment-file-read-differently: ${fixture.environmentFile}: PASSWORD reaches the process under fixture-supervisor otherwise than the application reads it; write the value in single quotes`,
    );
    expect(activations).toBe(0);
  }, 120_000);
});

describe('devkit env writes only what every reader reads alike', () => {
  test('each value is written in a form the application grammar reads back unchanged', async () => {
    const root = await tempRoot('env-serializer-');
    const file = path.join(root, '.env');
    const values = {
      BARE: 'plain-value_1.2:3@host/path+x',
      HASH: 'ab#cd',
      SPACED: '  padded value  ',
      BACKSLASH: 'a\\b\\\\c',
      DOLLAR: 'cost $HOME $\u007BX}',
      DOUBLE_QUOTE: 'say "hi"',
      SINGLE_QUOTE: "it's",
      MULTILINE: 'line one\nline two',
      EMPTY: '',
    };
    await writeEnvFileAtomic(file, values);

    expect(readEnvironmentFile(file)).toEqual(values);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const written = await readFile(file, 'utf8');
    expect(written).toContain("HASH='ab#cd'\n");
    expect(written).toContain("BACKSLASH='a\\b\\\\c'\n");
    expect(written).toContain('SINGLE_QUOTE="it\'s"\n');
    expect(written).toContain('BARE=plain-value_1.2:3@host/path+x\n');
  });

  test('a value no form carries alike is refused by name, never written and never printed', async () => {
    const root = await tempRoot('env-serializer-refused-');
    const file = path.join(root, '.env');
    const cases: ReadonlyArray<readonly [string, string]> = [
      [`it's "CANARY_SECRET_7781"`, 'single quote together with a double quote'],
      [
        `it's\\CANARY_SECRET_7781`,
        'single quote together with a double quote or a backslash',
      ],
      ['tab\there CANARY_SECRET_7781\r', 'whitespace'],
      ['CANARY_SECRET_7781 ends\\', 'ends in a backslash'],
    ];
    for (const [value, reason] of cases) {
      const refusal = await writeEnvFileAtomic(file, { TOKEN: value }).then(
        () => null,
        (error: unknown) => String(error),
      );
      expect(refusal).toContain('env-value-unrepresentable: TOKEN');
      expect(refusal).toContain(reason);
      expect(refusal).not.toContain('CANARY_SECRET_7781');
      expect(await pathExists(file)).toBeFalse();
    }
  });
});

describe('the port the node issued wins in a revision-bound unit', () => {
  test('the project file comes first and the binding file after it, so the binding is what systemd keeps', async () => {
    const runtimeRoot = await tempRoot('env-unit-order-');
    const project = makeDependsOnProject(runtimeRoot, new OrderedSystemdDriver(), {
      withBoot: true,
    });
    const unit = createRevisionBoundSystemdUnit({
      project,
      releaseSha: TARGET_SHA,
      processName: 'web',
      binding: {
        unit: 'web.service',
        boot: {
          launcher: '/usr/bin/env',
          args: [],
          user: 'app',
          group: 'app',
          probe: { kind: 'application-state', timeoutMs: 5_000 },
        },
      },
    });
    const lines = unit?.contents.split('\n') ?? [];
    const sources = lines.filter(
      (line) => line.startsWith('EnvironmentFile=') || line.startsWith('Environment='),
    );
    expect(sources[0]).toBe(`EnvironmentFile=${project.environmentFile}`);
    expect(sources[1]).toStartWith('EnvironmentFile=');
    expect(sources[1]).toEndWith('/web.environment');
    expect(sources.slice(2).every((line) => line.startsWith('Environment='))).toBeTrue();
  });
});
