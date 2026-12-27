import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { needs, testRequiring } from '../../../test/fixtures/native-required.ts';
import { requireProcessSync, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { verifySelf } from '../src/accountability/verify.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { ownerFileCheck, parseZoneinfoSymlinkTarget } from '../src/doctor-owner-check.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../src/package-supply-contract.ts';

const tempRoot = temporaryRoots();
const SDK_DIR = path.resolve(import.meta.dir, '..');
const DOCTOR_CLI = path.join(SDK_DIR, 'src/doctor-cli.ts');
const VALID_INTEGRITY =
  'sha512-IYmmqSV13A2xotmJHbOkwh8/sIzK/ZzVsDxoSJL7lSr8I4JMCMLopR4rCJJzVKo8IyK8OU1lXUiQjBT35DiijQ==';

async function createVerifiedNpmConsumer(): Promise<string> {
  const version = '0.301.0';
  const root = await tempRoot('devkit-doctor-owner-consumer-');
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'owner-check-consumer',
        private: true,
        type: 'module',
        scripts: {
          check: 'true',
          'devkit:verify': 'devkit-verify --gate .',
        },
        dependencies: { zod: '^4.6.7' },
        devDependencies: { stitchdevkit: version },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(root, '.gitignore'), 'node_modules/\n.devkit/gates.json\n');
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(
    path.join(root, '.devkit/gate.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        commands: ['bun run check'],
        impact: { excludedPaths: [] },
        attestationPath: '.devkit/gates.json',
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(root, 'bun.lock'),
    `${JSON.stringify(
      {
        lockfileVersion: 1,
        workspaces: {
          '': {
            name: 'owner-check-consumer',
            dependencies: { zod: '^4.6.7' },
            devDependencies: { stitchdevkit: version },
          },
        },
        packages: {
          stitchdevkit: [
            `stitchdevkit@${version}`,
            '',
            { peerDependencies: { zod: '^4.6.7' } },
            VALID_INTEGRITY,
          ],
          zod: ['zod@4.6.7', '', {}, VALID_INTEGRITY],
        },
      },
      null,
      2,
    )}\n`,
  );
  const installed = path.join(root, 'node_modules', 'stitchdevkit');
  await mkdir(path.join(installed, 'lib'), { recursive: true });
  await writeFile(
    path.join(installed, 'package.json'),
    `${JSON.stringify(
      {
        name: 'stitchdevkit',
        version,
        type: 'module',
        exports: { '.': './index.js' },
        devkitSupply: CURRENT_PACKAGE_SUPPLY,
        peerDependencies: { zod: '^4.6.7' },
        entrypoints: { update: './lib/entrypoints/update.js' },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(installed, 'index.js'), 'export const ok = true;\n');
  await writeFile(
    path.join(installed, 'lib', 'package-imports.json'),
    `${JSON.stringify(
      {
        schema: 'devkit-package-imports/v1',
        imports: { zod: ['zod'] },
      },
      null,
      2,
    )}\n`,
  );
  const zodDir = path.join(root, 'node_modules', 'zod');
  await mkdir(zodDir, { recursive: true });
  await writeFile(
    path.join(zodDir, 'package.json'),
    `${JSON.stringify(
      { name: 'zod', version: '4.6.7', type: 'module', exports: { '.': './index.js' } },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(zodDir, 'index.js'), 'export const ok = true;\n');
  requireProcessSync(['git', 'init', '-b', 'main'], root);
  requireProcessSync(
    ['git', 'config', 'user.email', 'doctor-test@example.invalid'],
    root,
  );
  requireProcessSync(['git', 'config', 'user.name', 'Doctor Test'], root);
  requireProcessSync(['git', 'add', '.'], root);
  requireProcessSync(['git', 'commit', '-m', 'init'], root);
  await verifySelf({ root });
  return root;
}

describe('parseZoneinfoSymlinkTarget', () => {
  test('extracts valid IANA zones from macOS/Unix zoneinfo symlink targets and rejects non-zoneinfo targets', () => {
    expect(parseZoneinfoSymlinkTarget('/var/db/timezone/zoneinfo/Asia/Yerevan')).toBe(
      'Asia/Yerevan',
    );
    expect(
      parseZoneinfoSymlinkTarget(
        '/usr/share/zoneinfo.default/America/Argentina/Buenos_Aires',
      ),
    ).toBe('America/Argentina/Buenos_Aires');
    expect(
      parseZoneinfoSymlinkTarget('/var/db/timezone/zoneinfo/Nowhere/Invalid'),
    ).toBeNull();
    expect(parseZoneinfoSymlinkTarget('/etc/something-else')).toBeNull();
    expect(parseZoneinfoSymlinkTarget('/var/db/timezone/zoneinfo/')).toBeNull();
  });
});

describe('ownerFileCheck', () => {
  test('warns on macOS when owner file diverges from /etc/localtime, and passes when they match or localtime is absent', async () => {
    const configDir = await tempRoot('owner-check-darwin-');
    const ownerFile = path.join(configDir, 'devkit', 'owner.json');
    await mkdir(path.dirname(ownerFile), { recursive: true });
    await writeFile(
      ownerFile,
      JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Asia/Kuala_Lumpur' }),
    );
    const localtimePath = path.join(configDir, 'localtime');
    await symlink('/var/db/timezone/zoneinfo/Asia/Yerevan', localtimePath);

    const drifted = await ownerFileCheck({
      environment: { XDG_CONFIG_HOME: configDir },
      platform: 'darwin',
      localtimePath,
    });
    expect(drifted).toMatchObject({
      id: 'owner-file',
      status: 'warning',
      blocking: false,
    });
    expect(drifted.detail).toContain(ownerFile);
    expect(drifted.detail).toContain('Asia/Kuala_Lumpur');
    expect(drifted.detail).toContain('Asia/Yerevan');

    await writeFile(
      ownerFile,
      JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Asia/Yerevan' }),
    );
    const matched = await ownerFileCheck({
      environment: { XDG_CONFIG_HOME: configDir },
      platform: 'darwin',
      localtimePath,
    });
    expect(matched).toMatchObject({
      id: 'owner-file',
      status: 'passed',
      blocking: false,
    });
    expect(matched.detail).toContain('Asia/Yerevan');
    expect(matched.detail).toContain(localtimePath);

    const withoutLocaltime = await ownerFileCheck({
      environment: { XDG_CONFIG_HOME: configDir },
      platform: 'darwin',
      localtimePath: path.join(configDir, 'absent-localtime'),
    });
    expect(withoutLocaltime).toMatchObject({
      id: 'owner-file',
      status: 'passed',
      blocking: false,
    });

    const onLinux = await ownerFileCheck({
      environment: { XDG_CONFIG_HOME: configDir },
      platform: 'linux',
      localtimePath,
    });
    expect(onLinux).toMatchObject({
      id: 'owner-file',
      status: 'passed',
      blocking: false,
    });
  });

  test('warns non-blockingly when owner file is missing and fails blockingly with the path on corrupt JSON, invalid schema, or unknown IANA zone', async () => {
    const emptyConfig = await tempRoot('owner-check-absent-');
    const missing = await ownerFileCheck({
      environment: { XDG_CONFIG_HOME: emptyConfig },
      platform: 'linux',
    });
    expect(missing).toMatchObject({
      id: 'owner-file',
      status: 'warning',
      blocking: false,
    });
    expect(missing.detail).toContain(path.join(emptyConfig, 'devkit', 'owner.json'));

    const brokenCases: ReadonlyArray<readonly [string, string]> = [
      ['{"schema":', 'not readable JSON'],
      [JSON.stringify({ schema: 'wrong/v0', timeZone: 'Asia/Yerevan' }), 'schema'],
      [
        JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Nowhere/Land' }),
        'Nowhere/Land',
      ],
    ];
    for (const [text, reason] of brokenCases) {
      const brokenConfig = await tempRoot('owner-check-broken-');
      const file = path.join(brokenConfig, 'devkit', 'owner.json');
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text);
      const check = await ownerFileCheck({
        environment: { XDG_CONFIG_HOME: brokenConfig },
        platform: 'linux',
      });
      expect(check).toMatchObject({
        id: 'owner-file',
        status: 'failed',
        blocking: true,
      });
      expect(check.detail).toContain(file);
      expect(check.detail).toContain(reason);
    }
  });
});

describe('devkit doctor owner-file integration', () => {
  test('keeps verified consumers ready on matching or missing owner file, warns on macOS drift, and exits 1 with the path on broken JSON', async () => {
    const consumer = await createVerifiedNpmConsumer();
    const xdg = await tempRoot('owner-check-cli-');
    const ownerFile = path.join(xdg, 'devkit', 'owner.json');
    const localtimePath = path.join(xdg, 'localtime');
    await symlink('/var/db/timezone/zoneinfo/Asia/Yerevan', localtimePath);

    /* Missing owner file: warning in doctorConsumer and CLI exits 0 with ⚠. */
    const missingCli = await runProcess(['bun', DOCTOR_CLI, consumer], consumer, {
      environmentWith: { XDG_CONFIG_HOME: xdg },
    });
    expect(missingCli.exitCode, missingCli.stderr).toBe(0);
    expect(missingCli.stdout).toContain('⚠ owner-file-missing');

    /* macOS drift via doctorConsumer: stays verified/ready with warning check. */
    await mkdir(path.dirname(ownerFile), { recursive: true });
    await writeFile(
      ownerFile,
      JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Asia/Kuala_Lumpur' }),
    );
    const driftedDoctor = await doctorConsumer({
      root: consumer,
      ownerFile: {
        environment: { XDG_CONFIG_HOME: xdg },
        platform: 'darwin',
        localtimePath,
      },
    });
    expect(
      driftedDoctor.checks.filter((check) => check.blocking && check.status === 'failed'),
    ).toEqual([]);
    expect(driftedDoctor.checks.find((check) => check.id === 'owner-file')).toMatchObject(
      {
        status: 'warning',
        blocking: false,
      },
    );

    /* Matching owner file: clean ✓ and exit 0. */
    await writeFile(
      ownerFile,
      JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Asia/Yerevan' }),
    );
    const cleanCli = await runProcess(['bun', DOCTOR_CLI, consumer], consumer, {
      environmentWith: { XDG_CONFIG_HOME: xdg },
    });
    expect(cleanCli.exitCode, cleanCli.stderr).toBe(0);
    expect(cleanCli.stdout).toContain(`✓ owner file ${ownerFile} declares Asia/Yerevan`);

    /* Corrupt JSON: blocking failure, ready: false, CLI prints ✗ with exact path and exits 1. */
    await writeFile(ownerFile, '{"schema":');
    const brokenDoctor = await doctorConsumer({
      root: consumer,
      ownerFile: {
        environment: { XDG_CONFIG_HOME: xdg },
        platform: 'linux',
      },
    });
    expect(brokenDoctor.ready).toBeFalse();
    expect(
      brokenDoctor.checks.filter((check) => check.blocking && check.status === 'failed'),
    ).toEqual([
      expect.objectContaining({
        id: 'owner-file',
        status: 'failed',
        blocking: true,
        detail: expect.stringContaining(ownerFile),
      }),
    ]);
    const brokenCli = await runProcess(['bun', DOCTOR_CLI, consumer], consumer, {
      environmentWith: { XDG_CONFIG_HOME: xdg },
    });
    expect(brokenCli.exitCode).toBe(1);
    expect(brokenCli.stdout).toContain(
      `✗ document-stamp-owner-file-invalid: ${ownerFile}`,
    );
    expect(brokenCli.stdout).toContain('not readable JSON');
  });

  testRequiring(needs.node())(
    'ownerFileCheck reads XDG_CONFIG_HOME from process.env under Node.js when Bun is absent',
    async () => {
      const xdgConfig = await tempRoot('owner-check-node-env-');
      const ownerFile = path.join(xdgConfig, 'devkit', 'owner.json');
      await mkdir(path.dirname(ownerFile), { recursive: true });
      await writeFile(
        ownerFile,
        JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Asia/Yerevan' }),
      );
      const modulePath = path.resolve(import.meta.dir, '../src/doctor-owner-check.ts');
      const script = [
        `import { ownerFileCheck } from ${JSON.stringify(modulePath)};`,
        'const result = await ownerFileCheck({ platform: "linux" });',
        'console.log(JSON.stringify({ hasBun: typeof Bun !== "undefined", result }));',
      ].join('\n');
      const outcome = await runProcess(
        ['node', '--input-type=module', '--eval', script],
        xdgConfig,
        { environmentWith: { XDG_CONFIG_HOME: xdgConfig } },
      );
      expect(outcome.exitCode, outcome.stderr).toBe(0);
      const parsed = JSON.parse(outcome.stdout);
      expect(parsed.hasBun).toBe(false);
      expect(parsed.result).toMatchObject({
        id: 'owner-file',
        status: 'passed',
        blocking: false,
      });
      expect(parsed.result.detail).toContain(ownerFile);
    },
  );
});
