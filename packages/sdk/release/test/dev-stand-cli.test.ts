import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { runDevkitDev } from '../src/dev-stand/bin.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { mutateDevStandsState } from '../src/node/dev-stands/policy-store.ts';
import { createMockHost, expectRefusalCode } from './fixtures/dev-stand-launcher-host.ts';

const tempRoot = temporaryRoots();
const WORKSPACE_ROOT = path.resolve(import.meta.dir, '../../../..');
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/dev-stand/cli.ts');

describe('devkit-dev CLI discovery, help, and explain --json', () => {
  test('devkit-dev --help exits 0 with canonical usage line, and missing command exits 1', async () => {
    const helpResult = await runProcess(['bun', CLI_ENTRY, '--help'], WORKSPACE_ROOT);
    expect(helpResult.exitCode).toBe(0);
    expect(helpResult.stdout).toContain(
      'Usage: devkit-dev <explain|apply|up|down|restart|status|ready|ports|graph|logs|remove> [options]',
    );

    const missingResult = await runProcess(['bun', CLI_ENTRY], WORKSPACE_ROOT);
    expect(missingResult.exitCode).toBe(1);
    expect(missingResult.stderr).toContain('dev-stand-args-invalid');
  });

  test('walks upward from nested subdirectory to discover devkit.dev.ts and outputs explain --json', async () => {
    const root = await tempRoot('dev-stand-cli-');
    const nested = path.join(root, 'apps/api/src');
    await mkdir(nested, { recursive: true });
    const contractUrl = path.resolve(import.meta.dir, '../src/dev-stand/contract.ts');
    await writeFile(
      path.join(root, 'devkit.dev.ts'),
      [
        `import { defineDevStand } from ${JSON.stringify(contractUrl)};`,
        'export default defineDevStand({',
        "  id: 'cli-demo',",
        '  roles: [',
        '    {',
        "      id: 'api',",
        "      cwd: 'apps/api',",
        "      command: { executable: 'bun', args: ['--watch', 'src/index.ts'] },",
        "      memoryPause: { mode: 'pausable', reason: 'API dev server' },",
        '    },',
        '  ],',
        '});',
        '',
      ].join('\n'),
    );

    const lines: string[] = [];
    const mockDriver = createDefaultDevStandHostDriver({
      platform: 'darwin',
      signedLaunchdLauncher: async () => ({
        executable:
          '/Users/fixture-user/.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher',
        bundleIdentifier: 'com.stitchdevkit.agent',
      }),
      previewIdentity: () => ({ user: 'devuser', group: 'devgroup' }),
      which: (name) => (name === 'bun' ? '/usr/local/bin/bun' : null),
    });
    const code = await runDevkitDev({
      cwd: nested,
      args: ['explain', '--json', '--bun-path', '/usr/local/bin/bun'],
      driver: mockDriver,
      write: (line) => lines.push(line),
      skipDevkitCheck: true,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(lines.join('\n'));
    expect(parsed.plan.id).toBe('cli-demo');
    expect(parsed.plan.units[0].unit).toBe('cli-demo-api-dev.service');
    expect(parsed.startWaves).toEqual([['api']]);

    // Also run via real executable cli.ts with --config and --user against an isolated node root
    const isolatedNodeRoot = await tempRoot('dev-stand-cli-node-');
    const execResult = await runProcess(
      [
        'bun',
        CLI_ENTRY,
        'explain',
        '--json',
        '--config',
        path.join(root, 'devkit.dev.ts'),
        '--user',
        'root',
        '--bun-path',
        '/usr/local/bin/bun',
      ],
      root,
      { environmentWith: { [NODE_ROOT_ENVIRONMENT]: isolatedNodeRoot } },
    );
    expect(execResult.stderr).toBe('');
    expect(execResult.exitCode).toBe(0);
    const cliParsed = JSON.parse(execResult.stdout);
    expect(cliParsed.plan.id).toBe('cli-demo');
    expect(cliParsed.plan.units[0].contents).toContain(
      process.platform === 'darwin'
        ? 'stitchdevkit-dev-stand:v1:'
        : '[X-StitchDevKit-DevStand]',
    );

    // Verify physical DevKit mismatch refusal when another node_modules/stitchdevkit is installed
    const fakeInstalledDir = path.join(root, 'node_modules/stitchdevkit');
    await mkdir(fakeInstalledDir, { recursive: true });
    await writeFile(
      path.join(fakeInstalledDir, 'package.json'),
      JSON.stringify({ name: 'stitchdevkit', version: '0.0.1-other' }),
    );
    await expectRefusalCode(
      () =>
        runDevkitDev({
          cwd: root,
          args: ['explain', '--json'],
          driver: mockDriver,
          write: () => {},
        }),
      'dev-stand-devkit-mismatch',
    );
  });

  test('dispatches scripts/dev/stand-config.ts discovery and human-readable CLI formatting for all commands', async () => {
    const host = await createMockHost();
    const configDir = path.join(host.repoRoot, 'scripts/dev');
    await mkdir(configDir, { recursive: true });
    const contractUrl = path.resolve(import.meta.dir, '../src/dev-stand/contract.ts');
    await writeFile(
      path.join(configDir, 'stand-config.ts'),
      [
        `import { defineDevStand } from ${JSON.stringify(contractUrl)};`,
        'export const devStand = defineDevStand({',
        "  id: 'full-cli',",
        '  roles: [',
        '    {',
        "      id: 'api',",
        "      command: { executable: 'bun', args: ['--watch', 'index.ts'] },",
        "      memoryPause: { mode: 'pausable', reason: 'API dev server' },",
        '    },',
        '  ],',
        '});',
        '',
      ].join('\n'),
    );

    const runCli = async (args: string[]) => {
      const out: string[] = [];
      const code = await runDevkitDev({
        cwd: host.repoRoot,
        args,
        driver: host.driver,
        write: (line) => out.push(line),
        skipDevkitCheck: true,
      });
      return { code, text: out.join('\n') };
    };

    const explained = await runCli(['explain', '--user', 'devuser']);
    expect(explained.code).toBe(0);
    expect(explained.text).toContain('DEV stand: full-cli');

    const applied = await runCli(['apply', '--user', 'devuser']);
    expect(applied.code).toBe(0);
    expect(applied.text).toContain('Applied DEV stand "full-cli"');

    const up = await runCli(['up', '--user', 'devuser']);
    expect(up.code).toBe(0);
    expect(up.text).toContain('Started DEV stand "full-cli"');

    const status = await runCli(['status', '--user', 'devuser']);
    expect(status.code).toBe(0);
    expect(status.text).toContain('full-cli-api-dev.service');

    const logs = await runCli(['logs', '-n', '20', 'api']);
    expect(logs.code).toBe(0);
    expect(logs.text).toContain('line-1');

    const restarted = await runCli(['restart', '--user', 'devuser', 'api']);
    expect(restarted.code).toBe(0);
    expect(restarted.text).toContain('Stopped DEV stand "full-cli"');
    expect(restarted.text).toContain('Started DEV stand "full-cli"');

    /* Parked by the node: `restart` puts the dependencies back before a role starts, and a stand
       with no lockfile to install from is refused there, before its roles are touched. */
    const nodeState = path.join(host.driver.stateRoot, 'node');
    const nodeProfile = path.join(host.driver.policyDir, 'apps-profile.json');
    await writeFile(
      nodeProfile,
      `${JSON.stringify({ schema: 'host-apps-profile/v1', mode: 'systemd', nodeId: 'test-dev-node', environment: 'development', stateRoot: nodeState })}\n`,
    );
    await mutateDevStandsState(nodeState, (state) => {
      state.stands['full-cli'] = {
        state: 'cold',
        since: '2026-12-18T07:00:00.000Z',
        pin: null,
        extendedUntil: null,
        lastPark: {
          at: '2026-12-18T07:00:00.000Z',
          dfBeforeFreeBytes: 0,
          dfAfterFreeBytes: 0,
          freedBytes: 0,
          removedDirectoryBytes: 0,
        },
        lastWake: null,
      };
    });
    await expect(runCli(['restart', '--user', 'devuser', 'api'])).rejects.toMatchObject({
      code: 'lockfile-missing',
    });
    await rm(nodeProfile);

    const down = await runCli(['down']);
    expect(down.code).toBe(0);
    expect(down.text).toContain('Stopped DEV stand "full-cli"');

    const removed = await runCli(['remove']);
    expect(removed.code).toBe(0);
    expect(removed.text).toContain('Removed DEV stand "full-cli"');

    await expectRefusalCode(() => runCli(['apply', 'api']), 'dev-stand-args-invalid');
    await expectRefusalCode(
      () => runCli(['up', '--apply', '--no-apply']),
      'dev-stand-args-invalid',
    );
    await expectRefusalCode(
      () => runCli(['status', '--follow']),
      'dev-stand-args-invalid',
    );
  });
});
