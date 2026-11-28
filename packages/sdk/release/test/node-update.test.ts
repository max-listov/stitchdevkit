import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { watchNodeUpdateCancellation } from '../src/node/update/cancellation.ts';
import {
  configureNodeUpdateSource,
  NodeUpdateSourceResultSchema,
} from '../src/node/update/configuration.ts';
import {
  NodeUpdateResultSchema,
  nodeUpdateExitCode,
} from '../src/node/update/contract.ts';
import { NODE_UPDATE_FAILURES_DIRECTORY } from '../src/node/update/failure-records.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { configured, nodeUpdateTest, verified } from './fixtures/node-update-node.ts';
import { createUpdateNode } from './fixtures/node-update-origin.ts';

describe('one node update owner', () => {
  test('check reads a signed source without writing the replica, active link or receipt', async () => {
    const node = await configured();
    const result = await runNodeUpdate({
      request: { mode: 'check' },
      targetRoot: node.targetRoot,
      verify: verified,
    });
    expect(result.status).toBe('available');
    expect(result.target?.revision).toBe(1);
    expect(result.target?.version).toBe('2.0.0');
    expect(result.proof?.version).toBe('1.0.0');
    expect(
      await Bun.file(path.join(node.root, 'replica/channels/stable.json')).exists(),
    ).toBe(false);
    expect(await Bun.file(path.join(node.stateRoot, 'node-update.json')).exists()).toBe(
      false,
    );
    expect(
      await Bun.file(path.join(node.stateRoot, 'locks/node-update.lock')).exists(),
    ).toBe(false);
  });
  nodeUpdateTest(
    'updated and current runs each verify once; current does not run the installer again',
    async () => {
      const node = await configured();
      let installs = 0;
      let verifications = 0;
      const input = {
        request: { mode: 'apply' },
        targetRoot: node.targetRoot,
        verify: async (verification) => {
          verifications += 1;
          return verified(verification);
        },
        apply: async ({ version }: { version: string }) => {
          installs += 1;
          await mkdir(path.join(node.libraryRoot, version), { recursive: true });
          await rm(path.join(node.libraryRoot, 'current'));
          await symlink(
            path.join(node.libraryRoot, version),
            path.join(node.libraryRoot, 'current'),
          );
          return { ok: true, detail: 'installed' };
        },
      } satisfies Parameters<typeof runNodeUpdate>[0];
      const first = await runNodeUpdate(input);
      expect(first.status).toBe('updated');
      expect(first.selfVerification).toBe('verified');
      expect(first.observedVersion).toBe('2.0.0');
      expect(verifications).toBe(1);
      const second = await runNodeUpdate(input);
      expect(second.status).toBe('current');
      expect(second.selfVerification).toBe('verified');
      expect(second.proof?.version).toBe('2.0.0');
      expect(verifications).toBe(2);
      expect(installs).toBe(1);
      const receipt = NodeUpdateResultSchema.parse(
        JSON.parse(await readFile(path.join(node.stateRoot, 'node-update.json'), 'utf8')),
      );
      expect(receipt.operationId).toBe(second.operationId);
    },
  );
  test('missing source is named without guessing the delivery host from the binding', async () => {
    const node = await configured();
    const profileFile = path.join(node.targetRoot, 'etc/stitchdevkit/apps-profile.json');
    const profile = HostAppsProfileSchema.parse(
      JSON.parse(await readFile(profileFile, 'utf8')),
    );
    delete profile.surfaceUpdateSource;
    await writeFile(profileFile, JSON.stringify(profile));
    const result = await runNodeUpdate({
      request: { mode: 'check' },
      targetRoot: node.targetRoot,
    });
    expect(result.status).toBe('incomplete-source');
    expect(nodeUpdateExitCode(result)).toBe(1);
  });
  test('configuration preserves the old strict package binding and existing node policy', async () => {
    const node = await configured();
    const bindingFile = path.join(
      node.targetRoot,
      'etc/stitchdevkit/origin-profile.json',
    );
    const before = await readFile(bindingFile);
    await configureNodeUpdateSource({
      targetRoot: node.targetRoot,
      source: { kind: 'ssh', host: 'approved-source', root: '/srv/origin' },
    });
    expect(await readFile(bindingFile)).toEqual(before);
    const profile = HostAppsProfileSchema.parse(
      JSON.parse(
        await readFile(
          path.join(node.targetRoot, 'etc/stitchdevkit/apps-profile.json'),
          'utf8',
        ),
      ),
    );
    expect(profile.nodeId).toBe('fixture');
    expect(profile.surfaceUpdateSource?.kind).toBe('ssh');
  });
  nodeUpdateTest(
    'a hold during delivery refuses before replica publication or installation',
    async () => {
      const node = await configured();
      let installs = 0;
      const result = await runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: node.targetRoot,
        verify: verified,
        onEvent: (event) => {
          if (event.stage === 'delivery' && event.state === 'completed')
            writeFileSync(
              path.join(node.stateRoot, 'surface-hold.json'),
              JSON.stringify({
                schema: 'node-surface-hold/v1',
                reason: 'operator hold',
                version: '1.0.0',
                heldAt: '2026-10-02T00:00:00Z',
              }),
            );
        },
        apply: async () => {
          installs += 1;
          return { ok: false, detail: 'must not run' };
        },
      });
      expect(result.status).toBe('held');
      expect(installs).toBe(0);
    },
  );
  nodeUpdateTest(
    'controlled cancellation before delivery changes no active state',
    async () => {
      const node = await configured();
      const controller = new AbortController();
      const result = await runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: node.targetRoot,
        signal: controller.signal,
        onEvent: (event) => {
          if (event.stage === 'delivery' && event.state === 'started') controller.abort();
        },
      });
      expect(result.status).toBe('cancelled');
      expect(nodeUpdateExitCode(result)).toBe(130);
      expect(
        await Bun.file(path.join(node.root, 'replica/channels/stable.json')).exists(),
      ).toBe(false);
    },
  );
  test('an unchanged node still refuses a failed fresh candidate proof', async () => {
    const node = await configured('2.0.0');
    const result = await runNodeUpdate({
      request: { mode: 'check' },
      targetRoot: node.targetRoot,
      verify: async () => {
        throw new NodeUpdateRefusal('candidate-version-mismatch');
      },
    });
    expect(result.status).toBe('failed');
    expect(result.selfVerification).toBe('failed');
    expect(result.detail).toBe('node-update-candidate-version-mismatch');
    /* A check files its cause as an apply does: the result carries only the machine word. */
    const directory = path.join(
      hostAppsPlatformPaths({ targetRoot: node.targetRoot }).stateRoot,
      NODE_UPDATE_FAILURES_DIRECTORY,
    );
    const names = await readdir(directory);
    expect(names).toEqual([
      expect.stringMatching(
        new RegExp(`\\.${result.stage}\\.${result.operationId.slice(0, 8)}\\.log$`),
      ),
    ]);
    expect(await readFile(path.join(directory, names[0] ?? ''), 'utf8')).toContain(
      'candidate-version-mismatch',
    );
  });

  /* launchd discards a scheduled run's output: the failure file is its one record, so it says when and where. */
  nodeUpdateTest(
    'a failed apply files its time, stage and versions with its cause, beside the one before it',
    async () => {
      const node = await configured('2.0.0');
      const before = Date.now();
      const reported: unknown[] = [];
      const failing = (code: 'candidate-version-mismatch' | 'candidate-plane-mismatch') =>
        runNodeUpdate({
          request: { mode: 'apply' },
          targetRoot: node.targetRoot,
          onError: (error) => reported.push(error),
          verify: async () => {
            throw new NodeUpdateRefusal(code);
          },
        });
      const first = await failing('candidate-version-mismatch');
      const second = await failing('candidate-plane-mismatch');
      expect([first.status, second.status]).toEqual(['failed', 'failed']);
      /* Only the refusals themselves are reported: the record of each was written. */
      expect(reported.map(String)).toEqual([
        String(new NodeUpdateRefusal('candidate-version-mismatch')),
        String(new NodeUpdateRefusal('candidate-plane-mismatch')),
      ]);
      const directory = path.join(
        hostAppsPlatformPaths({ targetRoot: node.targetRoot }).stateRoot,
        NODE_UPDATE_FAILURES_DIRECTORY,
      );
      const names = (await readdir(directory)).sort();
      expect(names).toHaveLength(2);
      const filed = await Promise.all(
        names.map((name) => readFile(path.join(directory, name), 'utf8')),
      );
      for (const [index, result] of [first, second].entries()) {
        const [opening = '', ...cause] = (filed[index] ?? '').split('\n');
        const [at = '', ...fields] = opening.split(' ');
        expect(Date.parse(at)).toBeGreaterThanOrEqual(before - 1_000);
        /* The stage the run failed in and the operation, the same ones its result names. */
        expect(fields).toEqual([
          `stage=${result.stage}`,
          `operation=${result.operationId}`,
          `from=${result.fromVersion ?? 'none'}`,
          `target=${result.target?.version ?? 'none'}`,
        ]);
        expect(names[index]).toEndWith(
          `.${result.stage}.${result.operationId.slice(0, 8)}.log`,
        );
        expect(result.stage).not.toBe('preflight');
        expect(cause.join('\n')).toContain(
          index === 0 ? 'candidate-version-mismatch' : 'candidate-plane-mismatch',
        );
      }
    },
  );

  describe('a failed check reports its code as it always did, and only a named refusal reports one', () => {
    const REPORTED: [Error, string][] = [
      [
        new NodeUpdateRefusal('candidate-version-mismatch'),
        'node-update-candidate-version-mismatch',
      ],
      [
        new NodeUpdateRefusal('ssh-authentication', {
          cause: new Error('Permission denied'),
        }),
        'node-update-ssh-authentication',
      ],
      [
        new NodeUpdateRefusal('source-verification', { qualifier: 'identity-mismatch' }),
        'node-update-source-verification: identity-mismatch',
      ],
      [
        new NodeUpdateRefusal('replica-refused', { qualifier: 'corrupt-manifest' }),
        'node-update-replica-refused: corrupt-manifest',
      ],
    ];
    const WITHHELD = [
      /* A native error never speaks for itself, even when its text looks like a code. */
      new Error('node-update-candidate-version-mismatch'),
      new Error('EACCES: permission denied, open /var/secret/path'),
      /* A refusal that carries operator prose keeps it for the log. */
      new NodeUpdateRefusal('command-conflict', {
        note: 'devkit belongs to another owner',
      }),
      /* A qualifier that is not a machine word is prose too. */
      new NodeUpdateRefusal('source-verification', { qualifier: 'has spaces' }),
    ];
    for (const [error, detail] of REPORTED)
      test(`${detail}`, async () => {
        const node = await configured('2.0.0');
        const result = await runNodeUpdate({
          request: { mode: 'check' },
          targetRoot: node.targetRoot,
          verify: async () => {
            throw error;
          },
        });
        expect(result.detail).toBe(detail);
      });
    for (const error of WITHHELD)
      test(`withholds ${error.name}: ${error.message}`, async () => {
        const node = await configured('2.0.0');
        const result = await runNodeUpdate({
          request: { mode: 'check' },
          targetRoot: node.targetRoot,
          verify: async () => {
            throw error;
          },
        });
        expect(result.detail).toBe('node update failed during self-verification');
      });
  });

  /*
   * The refusal exists on Linux for an apply without root. The user it is judged as is given, so
   * the refusal is proven in every lane, the root one included.
   */
  linuxTest(
    'an unprivileged apply refuses before delivery and cannot acquire installation authority from an adapter or projected root',
    async () => {
      const node = await configured();
      const profileFile = path.join(
        node.targetRoot,
        'etc/stitchdevkit/apps-profile.json',
      );
      const before = await readFile(profileFile);
      const previous = await readlink(path.join(node.libraryRoot, 'current'));
      let installs = 0;
      let verifications = 0;
      const stages: string[] = [];
      const result = await runNodeUpdate({
        request: { mode: 'apply' },
        euid: 1000,
        targetRoot: node.targetRoot,
        onEvent: (event) => {
          stages.push(event.stage);
        },
        apply: async () => {
          installs += 1;
          return { ok: true, detail: 'must not run' };
        },
        verify: async (input) => {
          verifications += 1;
          return verified(input);
        },
      });
      expect(result).toMatchObject({
        status: 'failed',
        stage: 'preflight',
        observedVersion: '1.0.0',
        selfVerification: 'not-run',
      });
      expect(result.detail).toContain('host root privilege boundary');
      expect(installs).toBe(0);
      expect(verifications).toBe(0);
      expect(result.target).toBeNull();
      expect(result.transferredBytes).toBe(0);
      expect(stages).not.toContain('delivery');
      expect(await readFile(profileFile)).toEqual(before);
      expect(await readlink(path.join(node.libraryRoot, 'current'))).toBe(previous);
      expect(
        NodeUpdateResultSchema.parse(
          JSON.parse(
            await readFile(path.join(node.stateRoot, 'node-update.json'), 'utf8'),
          ),
        ),
      ).toMatchObject({
        status: 'failed',
        stage: 'preflight',
        selfVerification: 'not-run',
      });
      expect(
        await Bun.file(path.join(node.root, 'replica/channels/stable.json')).exists(),
      ).toBe(false);
      expect(nodeUpdateExitCode(result)).toBe(1);
    },
  );
});

describe('devkit facade', () => {
  test('documented SSH flags configure the declared source and reject incomplete or conflicting input without writes', async () => {
    const node = await configured();
    const profile = path.join(node.targetRoot, 'etc/stitchdevkit/apps-profile.json');
    const before = await readFile(profile, 'utf8');
    for (const args of [
      ['source', '--ssh-host', 'approved-source'],
      ['source', '--ssh-root', '/srv/origin'],
      ['source', '--ssh-host', 'bad host', '--ssh-root', '/srv/origin'],
      ['source', '--ssh-host', 'approved-source', '--ssh-root', 'relative'],
      [
        'source',
        '--local',
        '/store',
        '--ssh-host',
        'approved-source',
        '--ssh-root',
        '/srv/origin',
      ],
    ]) {
      let stderr = '';
      expect(
        await runDevkitCli({
          args,
          location: { targetRoot: node.targetRoot },
          stdout: () => {},
          stderr: (text) => {
            stderr += text;
          },
        }),
      ).toBe(2);
      expect(stderr.length).toBeGreaterThan(0);
      expect(await readFile(profile, 'utf8')).toBe(before);
    }
    let stdout = '';
    let stderr = '';
    expect(
      await runDevkitCli({
        args: [
          'source',
          '--ssh-host',
          'approved-source',
          '--ssh-root',
          '/srv/origin',
          '--json',
        ],
        location: { targetRoot: node.targetRoot },
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      }),
    ).toBe(0);
    expect(stderr).toBe('');
    expect(NodeUpdateSourceResultSchema.parse(JSON.parse(stdout))).toMatchObject({
      status: 'configured',
      source: { kind: 'ssh', host: 'approved-source', root: '/srv/origin' },
    });
    expect(
      HostAppsProfileSchema.parse(JSON.parse(await readFile(profile, 'utf8')))
        .surfaceUpdateSource,
    ).toEqual({ kind: 'ssh', host: 'approved-source', root: '/srv/origin' });
  });
  test('a closed progress pipe becomes cooperative cancellation without an uncaught writer error', async () => {
    const node = await configured();
    let output = '';
    const code = await runDevkitCli({
      args: ['update', '--check'],
      location: { targetRoot: node.targetRoot },
      stdout: (text) => {
        output += text;
      },
      stderr: () => {
        throw Object.assign(new Error('closed fixture pipe'), { code: 'EPIPE' });
      },
      update: (input) => runNodeUpdate({ ...input, verify: verified }),
    });
    expect(code).toBe(130);
    expect(output).toContain('Update cancelled');
    expect(
      await Bun.file(path.join(node.root, 'replica/channels/stable.json')).exists(),
    ).toBe(false);
  });
  test('help and version resolve without reading a machine profile', async () => {
    for (const args of [['--help'], ['--version'], ['update', '--help']]) {
      let printed = '';
      const code = await runDevkitCli({
        args,
        location: { targetRoot: '/does-not-exist' },
        stdout: (text) => {
          printed += text;
        },
      });
      expect(code).toBe(0);
      expect(printed.length).toBeGreaterThan(0);
    }
  });
  test('JSON is one typed result and has no human progress', async () => {
    const node = await configured();
    let stdout = '';
    let stderr = '';
    const code = await runDevkitCli({
      args: ['update', '--check', '--json'],
      location: { targetRoot: node.targetRoot },
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      update: (input) => runNodeUpdate({ ...input, verify: verified }),
    });
    expect(code).toBe(0);
    expect(NodeUpdateResultSchema.parse(JSON.parse(stdout)).status).toBe('available');
    expect(stderr).toBe('');
  });
  test('unknown arguments fail before the updater and human errors go to stderr', async () => {
    let calls = 0;
    let stdout = '';
    let stderr = '';
    const code = await runDevkitCli({
      args: ['update', '--unknown'],
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      update: async () => {
        calls += 1;
        throw new Error('must not run');
      },
    });
    expect(code).toBe(2);
    expect(calls).toBe(0);
    expect(stdout).toBe('');
    expect(stderr.toLowerCase()).toContain('unknown');
  });
  test('the isolated installer cancellation declaration is observed and its watcher is disposed', async () => {
    const node = await createUpdateNode(null);
    const file = path.join(node.root, 'cancel.json');
    const watcher = await watchNodeUpdateCancellation(file);
    expect(watcher.signal.aborted).toBe(false);
    await writeFile(
      file,
      JSON.stringify({ schema: 'node-update-cancellation/v1', requested: true }),
    );
    await until(() => watcher.signal.aborted, 2_000, 'the cancellation watcher aborted');
    watcher.dispose();
  });
});
