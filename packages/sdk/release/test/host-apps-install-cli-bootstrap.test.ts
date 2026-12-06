import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import {
  formatHostAppsInstallUsage,
  runHostAppsInstallCli,
  runHostAppsInstallProtocol,
} from '../src/host-apps/install-cli.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';

const tempRoot = temporaryRoots();

describe('devkit-apps-install help, observed PM2 scopes and inline GitHub Releases source', () => {
  test('--help and -h print usage and exit 0 without requiring root or emitting terminal failure JSON', async () => {
    for (const flag of ['--help', '-h']) {
      let stdout = '';
      const exitCode = await runHostAppsInstallProtocol({
        args: [flag],
        uid: 1000,
        platform: 'linux',
        install: async () => {
          throw new Error('help must never invoke installHostApps');
        },
        write: (value) => {
          stdout += value;
        },
      });
      expect(exitCode).toBe(0);
      expect(stdout).toBe(formatHostAppsInstallUsage());
      expect(stdout).toContain('Usage: devkit-apps-install');
      expect(stdout).toContain('--observed-pm2-scope');
      expect(stdout).toContain('--github-releases');
      expect(stdout).toContain('--update-public-key');
      expect(stdout).not.toContain('node-surface-install-terminal/v1');
    }
  });

  test('writes repeatable --observed-pm2-scope and inline --github-releases into apps-profile.json while preserving launchd scopes', async () => {
    const targetRoot = await tempRoot.shortRoot('bs-');
    const keyRoot = await tempRoot.shortRoot('bk-');
    const edKey = generateKeyPairSync('ed25519');
    const pubKeyPath = path.join(keyRoot, 'release-pub.pem');
    await writeFile(
      pubKeyPath,
      String(edKey.publicKey.export({ type: 'spki', format: 'pem' })),
    );
    const profileFile = path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json');
    await mkdir(path.dirname(profileFile), { recursive: true });
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'node-bootstrap',
        environment: 'production',
        stateRoot: path.join(targetRoot, 'var/lib/stitchdevkit/apps'),
        observedScopes: {
          launchd: [{ domain: 'gui', osUid: 501 }],
        },
      })}\n`,
    );

    let output = '';
    const exitCode = await runHostAppsInstallCli({
      args: [
        '--target-root',
        targetRoot,
        '--node-id',
        'node-bootstrap',
        '--environment',
        'production',
        '--profile',
        'systemd',
        '--adapters',
        'systemd,pm2',
        '--observed-pm2-scope',
        '/root/.pm2',
        '--observed-pm2-scope',
        '/srv/app:v1/.pm2:1001',
        '--github-releases',
        'Example-Org/StitchDevKit',
        '--update-public-key',
        pubKeyPath,
      ],
      uid: 0,
      platform: 'linux',
      install: (options) =>
        installHostApps({
          ...options,
          buildBinary: async (_source, destination) => {
            await writeFile(destination, '#!/bin/sh\nexit 0\n');
          },
        }),
      write: (value) => {
        output += value;
      },
    });
    expect(exitCode).toBe(0);
    const receipt = JSON.parse(output);
    expect(receipt.profile.observedScopes).toEqual({
      launchd: [{ domain: 'gui', osUid: 501 }],
      pm2: [
        { managerScope: '/root/.pm2', osUid: 0 },
        { managerScope: '/srv/app:v1/.pm2', osUid: 1001 },
      ],
    });
    expect(receipt.profile.surfaceUpdateSource).toEqual({
      kind: 'github-releases',
      repository: 'Example-Org/StitchDevKit',
      publicKeyFile: pubKeyPath,
    });
    const onDisk = await readHostAppsProfile({ profileFile });
    expect(onDisk.observedScopes).toEqual(receipt.profile.observedScopes);
    expect(onDisk.surfaceUpdateSource).toEqual(receipt.profile.surfaceUpdateSource);
  });

  test('supports --update-root-public-key and infers invoking uid on macOS when --observed-pm2-scope omits :uid', async () => {
    const keyRoot = await tempRoot.shortRoot('mr-');
    const rootKey = generateKeyPairSync('ed25519');
    const rootPubKeyPath = path.join(keyRoot, 'root-pub.pem');
    await writeFile(
      rootPubKeyPath,
      String(rootKey.publicKey.export({ type: 'spki', format: 'pem' })),
    );
    let captured: Parameters<typeof installHostApps>[0] | null = null;
    await runHostAppsInstallCli({
      args: [
        '--observed-pm2-scope',
        '/Users/example-user/.pm2',
        '--github-releases',
        'example/repo',
        '--update-root-public-key',
        rootPubKeyPath,
      ],
      uid: 501,
      platform: 'darwin',
      install: async (options) => {
        captured = options;
        throw new Error('stop after argument parsing');
      },
    }).catch(() => undefined);
    expect(captured).toMatchObject({
      observedPm2Scopes: [{ managerScope: '/Users/example-user/.pm2', osUid: 501 }],
      surfaceUpdateSource: {
        kind: 'github-releases',
        repository: 'example/repo',
        rootPublicKeyFile: rootPubKeyPath,
      },
    });
  });

  test('refuses malformed scopes, conflicting update flags, and invalid key files before writing anything', async () => {
    const root = await tempRoot.shortRoot('iv-');
    const rsaKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPubPath = path.join(root, 'rsa-pub.pem');
    await writeFile(
      rsaPubPath,
      String(rsaKey.publicKey.export({ type: 'spki', format: 'pem' })),
    );
    const edKey = generateKeyPairSync('ed25519');
    const edPubPath = path.join(root, 'ed-pub.pem');
    await writeFile(
      edPubPath,
      String(edKey.publicKey.export({ type: 'spki', format: 'pem' })),
    );
    const notPemPath = path.join(root, 'not-a-key.txt');
    await writeFile(notPemPath, 'plain text');
    const declPath = path.join(root, 'source.json');
    await writeFile(
      declPath,
      JSON.stringify({ kind: 'github-releases', repository: 'example/repo' }),
    );
    let invoked = false;
    const installStub: typeof installHostApps = async () => {
      invoked = true;
      throw new Error('must not be called');
    };

    const invalidCases: Array<{ args: string[]; pattern: string }> = [
      { args: ['--observed-pm2-scope', 'relative/.pm2'], pattern: 'must be absolute' },
      { args: ['--observed-pm2-scope', '/root/.pm2:'], pattern: 'invalid uid' },
      { args: ['--observed-pm2-scope', '/root/.pm2:-1'], pattern: 'invalid uid' },
      { args: ['--observed-pm2-scope', '/root/.pm2:01'], pattern: 'invalid uid' },
      { args: ['--observed-pm2-scope', '/root/.pm2:abc'], pattern: 'invalid uid' },
      {
        args: ['--observed-pm2-scope', '/root/.pm2:4294967295'],
        pattern: 'uid out of range',
      },
      {
        args: ['--observed-pm2-scope', '/root/.pm2\n'],
        pattern: 'invalid --observed-pm2-scope',
      },
      {
        args: [
          '--observed-pm2-scope',
          '/root/.pm2',
          '--observed-pm2-scope',
          '/root/.pm2/',
        ],
        pattern: 'duplicate --observed-pm2-scope',
      },
      { args: ['--github-releases', '../..'], pattern: 'github repository segments' },
      {
        args: ['--update-public-key', edPubPath],
        pattern: '--update-public-key requires --github-releases',
      },
      {
        args: ['--update-root-public-key', edPubPath],
        pattern: '--update-root-public-key requires --github-releases',
      },
      {
        args: [
          '--github-releases',
          'example/repo',
          '--update-public-key',
          edPubPath,
          '--update-root-public-key',
          edPubPath,
        ],
        pattern: 'mutually exclusive',
      },
      {
        args: [
          '--update-source-declaration',
          declPath,
          '--github-releases',
          'example/repo',
        ],
        pattern: '--update-source-declaration cannot be combined',
      },
      {
        args: ['--github-releases', 'example/repo', '--update-public-key', rsaPubPath],
        pattern: 'not a valid Ed25519 public key PEM',
      },
      {
        args: [
          '--github-releases',
          'example/repo',
          '--update-root-public-key',
          notPemPath,
        ],
        pattern: 'not a valid Ed25519 public key PEM',
      },
      {
        args: [
          '--github-releases',
          'example/repo',
          '--update-public-key',
          path.join(root, 'missing.pem'),
        ],
        pattern: '--update-public-key cannot be read',
      },
      { args: ['--unknown-flag', 'x'], pattern: 'Usage: devkit-apps-install' },
    ];

    for (const testCase of invalidCases) {
      await expect(
        runHostAppsInstallCli({
          args: testCase.args,
          uid: 0,
          platform: 'linux',
          install: installStub,
        }),
      ).rejects.toThrow(testCase.pattern);
    }
    expect(invoked).toBe(false);
  });
});
