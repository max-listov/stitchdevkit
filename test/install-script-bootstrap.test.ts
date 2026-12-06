import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  buildSignedReleaseFixture,
  INSTALL_SCRIPT,
} from './fixtures/install-script-fixture.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('contrib/install.sh --bootstrap-host-apps', () => {
  test('--bootstrap-host-apps forwards flags and repeatable scopes safely, keeps --json valid, and still runs on fast-path re-runs', async () => {
    const root = await tempRoot('install-bootstrap-');
    const logPath = path.join(root, 'bootstrap-calls.jsonl');
    const appsInstallBody = [
      'import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";',
      'import path from "node:path";',
      'const args = process.argv.slice(2);',
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");`,
      'const rootIndex = args.indexOf("--target-root");',
      'const targetRoot = rootIndex >= 0 ? args[rootIndex + 1] : null;',
      'if (targetRoot) {',
      '  const profilePath = path.join(targetRoot, "etc/stitchdevkit/apps-profile.json");',
      '  mkdirSync(path.dirname(profilePath), { recursive: true });',
      '  writeFileSync(profilePath, JSON.stringify({ schema: "host-apps-profile/v1", surfaceUpdateSource: { kind: "github-releases", repository: "example/devkit" } }) + "\\n");',
      '}',
      'console.log(JSON.stringify({ schema: "host-apps-install-receipt/v2", ok: true }));',
      '',
    ].join('\n');
    const release = await buildSignedReleaseFixture(root, 'boot', {
      version: '0.99.5',
      appsInstallBody,
    });
    const prefix = path.join(root, 'prefix');
    const binDir = path.join(root, 'bin');
    const targetRoot = path.join(root, 'projected-host');
    const relPubKey = path.relative(root, release.pubKeyPath);
    const scopeWithSpaceAndDollar = '/srv/my $app/.pm2:1001';

    const first = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--dir',
        release.releaseDir,
        '--pubkey',
        relPubKey,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--repo',
        'example/devkit',
        '--bootstrap-host-apps',
        '--node-id',
        'node-alpha',
        '--environment',
        'production',
        '--profile',
        'systemd',
        '--adapters',
        'systemd,pm2',
        '--pm2-command',
        '/usr/local/bin/pm2',
        '--target-root',
        targetRoot,
        '--observed-pm2-scope',
        '/root/.pm2:0',
        '--observed-pm2-scope',
        scopeWithSpaceAndDollar,
        '--json',
      ],
      root,
    );
    expect(first.exitCode, first.stderr).toBe(0);
    const firstSummary = JSON.parse(first.stdout.trim());
    expect(firstSummary).toMatchObject({
      tool: 'stitchdevkit',
      installedVersion: '0.99.5',
      changed: true,
      configured: true,
    });

    // Ensure node_modules exists so the second run hits FAST_MATCH=1 (`changed: false`),
    // and verify --bootstrap-host-apps STILL invokes devkit-apps-install on fast-path re-runs.
    await mkdir(path.join(prefix, 'package/node_modules'), { recursive: true });
    const second = await runProcess(
      [
        '/bin/sh',
        INSTALL_SCRIPT,
        '--dir',
        release.releaseDir,
        '--pubkey',
        relPubKey,
        '--prefix',
        prefix,
        '--bin-dir',
        binDir,
        '--repo',
        'example/devkit',
        '--bootstrap-host-apps',
        '--node-id',
        'node-alpha',
        '--environment',
        'production',
        '--profile',
        'systemd',
        '--adapters',
        'systemd,pm2',
        '--pm2-command',
        '/usr/local/bin/pm2',
        '--target-root',
        targetRoot,
        '--observed-pm2-scope',
        '/root/.pm2:0',
        '--observed-pm2-scope',
        scopeWithSpaceAndDollar,
        '--json',
      ],
      root,
    );
    expect(second.exitCode, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout.trim())).toMatchObject({
      installedVersion: '0.99.5',
      changed: false,
      configured: true,
    });

    const invocations = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(invocations).toHaveLength(2);
    const expectedArgs = [
      '--github-releases',
      'example/devkit',
      '--update-public-key',
      await realpath(release.pubKeyPath),
      '--node-id',
      'node-alpha',
      '--environment',
      'production',
      '--profile',
      'systemd',
      '--adapters',
      'systemd,pm2',
      '--pm2-command',
      '/usr/local/bin/pm2',
      '--target-root',
      targetRoot,
      '--observed-pm2-scope',
      '/root/.pm2:0',
      '--observed-pm2-scope',
      scopeWithSpaceAndDollar,
    ];
    expect(invocations[0]).toEqual(expectedArgs);
    expect(invocations[1]).toEqual(expectedArgs);
  });

  test('--bootstrap-host-apps refuses invalid combinations with exit 2 before mutating disk', async () => {
    const root = await tempRoot('install-bootstrap-bad-');
    const cases: Array<{ args: string[]; pattern: string }> = [
      {
        args: ['--node-id', 'node-alpha'],
        pattern: 'require --bootstrap-host-apps',
      },
      {
        args: ['--bootstrap-host-apps', '--uninstall'],
        pattern: 'cannot be combined with --uninstall',
      },
      {
        args: ['--bootstrap-host-apps', '--no-install-deps'],
        pattern: 'cannot be combined with --no-install-deps',
      },
      {
        args: ['--bootstrap-host-apps', '--target-root', 'relative/root'],
        pattern: '--target-root must be an absolute path',
      },
      {
        args: ['--bootstrap-host-apps', '--target-root', ''],
        pattern: '--target-root must not be empty',
      },
      {
        args: ['--bootstrap-host-apps', '--node-id', ''],
        pattern: '--node-id must not be empty',
      },
      {
        args: ['--bootstrap-host-apps', '--github-releases', ''],
        pattern: '--github-releases must not be empty',
      },
      {
        args: ['--bootstrap-host-apps', '--observed-pm2-scope', ''],
        pattern: '--observed-pm2-scope must not be empty',
      },
      {
        args: ['--bootstrap-host-apps', '--observed-pm2-scope', '/root/.pm2\n/srv/.pm2'],
        pattern: '--observed-pm2-scope must not contain newlines',
      },
    ];
    for (const testCase of cases) {
      const result = await runProcess(
        ['/bin/sh', INSTALL_SCRIPT, ...testCase.args],
        root,
      );
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(testCase.pattern);
    }
  });
});
