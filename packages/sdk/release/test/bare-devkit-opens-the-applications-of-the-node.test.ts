import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { withDefaultCommand } from '../src/cli/dispatch.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import type { NodeUpdateStatusSchema } from '../src/node/update/status.ts';
import { renderNodeUpdateStatus } from '../src/node/update/status-presentation.ts';
import { terminalColors } from '../src/terminal/terminal-presentation.ts';

type NodeUpdateStatus = z.infer<typeof NodeUpdateStatusSchema>;

/*
 * `devkit` alone printed the state of the DevKit installation in eight lines a person could not
 * read (`DevKit 0.312.1 · unavailable`, `Updates: held · dev-build … active`). What a person on a
 * node opens `devkit` for is its applications, so the bare command opens `devkit apps`, and the
 * installation keeps its own command, `devkit status`, written to be read.
 */

describe('devkit without a command', () => {
  test('opens the applications of the node, and help and version stay its own', () => {
    expect(withDefaultCommand([])).toEqual(['apps']);
    expect(withDefaultCommand(['--json'])).toEqual(['apps', '--json']);
    expect(withDefaultCommand(['--help'])).toEqual(['--help']);
    expect(withDefaultCommand(['-h'])).toEqual(['-h']);
    expect(withDefaultCommand(['--version'])).toEqual(['--version']);
    expect(withDefaultCommand(['status'])).toEqual(['status']);
    expect(withDefaultCommand(['--json', 'consumer-update', 'x'])).toEqual([
      '--json',
      'consumer-update',
      'x',
    ]);
  });

  test('help still names status, the command the installation moved to', async () => {
    let out = '';
    const code = await runDevkitCli({
      args: ['--help'],
      env: { CI: '1' },
      stdout: (text) => {
        out += text;
      },
      stderr: () => undefined,
    });
    expect(code).toBe(0);
    expect(out).toContain('status');
  });
});

/** The node a recording showed: a dev build of 0.312.1 holding updates, its timer still running. */
const devBuildNode: NodeUpdateStatus = {
  schema: 'node-update-status/v1',
  binaryVersion: '0.312.1',
  configured: true,
  installationState: 'installed-configured',
  installedVersion: '0.312.1',
  freshness: {
    schema: 'node-engine-freshness/v1',
    status: 'unavailable',
    installedVersion: '0.312.1',
    authorityVersion: null,
    authorityRevision: null,
    authorityReleaseDigest: null,
    checkedAt: '2026-12-12T05:39:25.161Z',
    detail: 'configured for signed GitHub Releases (example/stitchdevkit)',
  },
  hold: {
    schema: 'node-surface-hold/v1',
    reason:
      'dev-build 36ff2cda28cd active; restore signed release with bun run dev:restore',
    heldAt: '2026-12-11T20:28:40.790Z',
    version: '0.312.1',
  },
  source: { kind: 'github-releases', repository: 'example/stitchdevkit' },
  automaticUpdates: {
    manager: 'systemd',
    unit: '/etc/systemd/system/stitchdevkit-apps-update.timer',
    status: 'scheduled',
    intervalSeconds: 900,
    nextRunAt: '2026-12-12T05:46:16.809Z',
    detail: 'The systemd timer is enabled and active.',
  },
  selfVerification: 'verified',
  proof: null,
  lastUpdate: null,
  lastReceipt: 'missing',
  devBuild: {
    schema: 'node-dev-delivery/v1',
    buildHash: '36ff2cda28cd96e7323e2d76374b54c66040b16fe732bef8e725044f987f7fcb',
    generationName: '0.312.1-dev.36ff2cda28cd',
    baseVersion: '0.312.1',
    installedAt: '2026-12-11T20:28:40.759Z',
    previousReleaseVersion: '0.312.0',
    previousBinarySha256:
      '6cb0d51c26315411ef8cea982850c1a3cf0265436448b2838967df8cd39a29b3',
    holdCreatedByDevDelivery: true,
    sourceLabel: 'working-tree',
  },
};

describe('devkit status', () => {
  test('says what runs here and what each field means, with the command under the field', () => {
    const plain = terminalColors({ interactive: false, color: false });
    expect(
      renderNodeUpdateStatus(devBuildNode, {
        colors: plain,
        now: Date.parse('2026-12-12T05:42:00.000Z'),
        timeZone: 'Asia/Yerevan',
      }),
    ).toBe(
      [
        '● DevKit 0.312.1 · dev build of 0.312.1',
        '  Services   installed and verified',
        '  Newest     not checked yet: status reads nothing from the network',
        '             → devkit update --check',
        '  Source     signed GitHub Releases of example/stitchdevkit',
        '  Updates    paused while a dev build runs here',
        '             → bun run dev:restore   (in the DevKit checkout: back to the signed release)',
        '  Schedule   every 15m · next 09:46 UTC+4, in 4m, and passes while updates are paused',
        '  Last run   none recorded',
        '  Dev build  0.312.1-dev.36ff2cda28cd from working-tree · installed 00:28 UTC+4, 9h 13m ago · signed release before it: 0.312.0',
        '',
      ].join('\n'),
    );
  });

  test('a published newer release and a failed verification are said with what to run', () => {
    const plain = terminalColors({ interactive: false, color: false });
    const rendered = renderNodeUpdateStatus(
      {
        ...devBuildNode,
        hold: null,
        devBuild: null,
        selfVerification: 'failed',
        selfVerificationFailure: 'node-read.service is not active',
        freshness: {
          ...devBuildNode.freshness,
          status: 'behind',
          authorityVersion: '0.313.0',
        },
      },
      { colors: plain, now: Date.parse('2026-12-12T05:42:00.000Z'), timeZone: 'UTC' },
    );
    expect(rendered).toContain(
      '  Services  verification failed: node-read.service is not active\n            → devkit doctor\n',
    );
    expect(rendered).toContain(
      '  Newest    0.313.0 is published\n            → devkit update\n',
    );
    expect(rendered).toContain('  Updates   allowed\n');
    expect(rendered.startsWith('● DevKit 0.312.1 · signed release\n')).toBe(true);
  });
});
