import { expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import {
  INSTALL_FAILURE_CODE_LINE,
  installFailureCode,
  installFailureCodeOf,
  NodeUpdateCandidateProofFailed,
  NodeUpdateFailedInstallSchema,
  readNodeUpdateInstallFailure,
} from '../src/node/update/install-terminal.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { configured, verified } from './fixtures/node-update-node.ts';
import { createUpdateNode } from './fixtures/node-update-origin.ts';

nodeUpdateTest(
  'actual installer manager output and recovery keep one terminal DTO and preserve failed self-verification',
  async () => {
    const node = await createUpdateNode(null);
    const evidence = path.join(node.root, 'manager-calls.json');
    const { stdout, stderr, exitCode } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/node-update-install-protocol.ts'),
        node.targetRoot,
        evidence,
      ],
      process.cwd(),
      { exact: true },
    );
    expect(exitCode).toBe(1);
    expect(NodeUpdateFailedInstallSchema.parse(JSON.parse(stdout))).toMatchObject({
      status: 'failed',
      selfVerification: 'failed',
    });
    expect(stdout.trim().split('\n')).toHaveLength(1);
    expect(stdout).not.toContain('→');
    expect(stderr).toContain('→');
    expect(stderr).toContain('MANAGER-STDOUT');
    expect(stderr).toContain('MANAGER-STDERR');
    expect(stderr).toContain('fixture-final-candidate-proof');
    /* The installer's own code line is the last thing it says. */
    expect(stderr.trimEnd().split('\n').at(-1)).toBe(
      `${INSTALL_FAILURE_CODE_LINE}candidate-self-verification-failed`,
    );
    expect(JSON.parse(await readFile(evidence, 'utf8'))).toEqual([
      'daemon-reload',
      'restart stitchdevkit-node-read.service',
      'start stitchdevkit-apps-update.timer',
      'stop stitchdevkit-apps-update.timer',
      'daemon-reload',
      'stop stitchdevkit-node-read.service',
    ]);
    expect(
      await Bun.file(path.join(node.targetRoot, 'usr/local/bin/apps')).exists(),
    ).toBe(false);
    const encoded = new TextEncoder();
    const failure = readNodeUpdateInstallFailure(
      encoded.encode(stdout),
      encoded.encode(stderr),
    );
    // A polluted stream remains invalid: the owner does not scan its last line.
    expect(() =>
      readNodeUpdateInstallFailure(
        encoded.encode(`→ false\n${stdout}`),
        encoded.encode(stderr),
      ),
    ).toThrow();
    const machine = await configured();
    expect(
      await runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: machine.targetRoot,
        verify: verified,
        apply: async (input) => {
          input.onStage?.('install', 'started');
          throw failure;
        },
      }),
    ).toMatchObject({
      status: 'failed',
      stage: 'install',
      selfVerification: 'failed',
      /* The answer names the installer's innermost coded cause and none of its text. */
      detail: 'node-update-candidate-install-failed: candidate-self-verification-failed',
    });
  },
);

nodeUpdateTest(
  'a failed install answers with the code its installer named, as a machine word or not at all',
  async () => {
    const full = Object.assign(
      new Error("ENOSPC: no space left on device, write '/private/state/candidate.tgz'"),
      {
        code: 'ENOSPC',
        syscall: 'write',
        errno: -28,
        path: '/private/state/candidate.tgz',
      },
    );
    /* The innermost stated code wins: the disk under the installer's own refusal. */
    expect(
      installFailureCodeOf(
        new NodeUpdateRefusal('candidate-package-failed', { cause: full }),
      ),
    ).toBe('enospc');
    expect(installFailureCodeOf(new NodeUpdateRefusal('candidate-package-failed'))).toBe(
      'candidate-package-failed',
    );
    /* How it failed goes with it, and where it does not fit the line the code stays alone. */
    const read = (qualifier: string) =>
      installFailureCodeOf(
        new NodeUpdateCandidateProofFailed(
          new NodeUpdateRefusal('candidate-read-failed', { qualifier }),
        ),
      );
    expect(read('exit-1-resident-unavailable')).toBe(
      'candidate-read-failed-exit-1-resident-unavailable',
    );
    expect(read('a'.repeat(60))).toBe('candidate-read-failed');
    expect(read('/private/state')).toBe('candidate-read-failed');
    /* A `code` that is not this package's and not the system's is somebody's text: a token, a host, prose. */
    for (const foreign of [
      new Error('plain, no code'),
      Object.assign(new Error('a tool said'), { code: 'ghp_0123456789abcdef' }),
      Object.assign(new Error('a tool said'), { code: 'node-01-dev' }),
      Object.assign(new Error('not a system error'), { code: 'ENOSPC' }),
      Object.assign(new Error('prose'), { code: 'the disk is full', syscall: 'write' }),
    ])
      expect(installFailureCodeOf(foreign)).toBeUndefined();
    /* Parallel failures answer by their first, whatever order the rest came in. */
    const busy = Object.assign(new Error('EBUSY'), { code: 'EBUSY', syscall: 'rename' });
    expect(installFailureCodeOf(new AggregateError([busy, full], 'two failed'))).toBe(
      'ebusy',
    );

    /* The updater reads the installer's last line and nothing above it. */
    const noise = [
      'MANAGER-STDERR',
      ' code: "EADDRINUSE"',
      `${INSTALL_FAILURE_CODE_LINE}eaddrinuse`,
      "ENOSPC: no space left on device, write '/private/state/candidate.tgz'",
      '    code: "ENOSPC"',
    ].join('\n');
    expect(installFailureCode(`${noise}\n${INSTALL_FAILURE_CODE_LINE}enospc\n`)).toBe(
      'enospc',
    );
    for (const silent of [
      noise,
      `${noise}\n${INSTALL_FAILURE_CODE_LINE}/private/state\n`,
      `${noise}\n${INSTALL_FAILURE_CODE_LINE}the disk is full\n`,
      `${noise}\n${INSTALL_FAILURE_CODE_LINE}${'a'.repeat(65)}\n`,
      `${noise}\n${INSTALL_FAILURE_CODE_LINE}enospc\nand a line after it\n`,
      '',
    ])
      expect(installFailureCode(silent)).toBeUndefined();

    const encoded = new TextEncoder();
    const terminal = encoded.encode(
      JSON.stringify({
        schema: 'node-surface-install-terminal/v1',
        status: 'failed',
        selfVerification: 'not-run',
      }),
    );
    const answer = async (stderr: string) => {
      const machine = await configured();
      const failure = readNodeUpdateInstallFailure(terminal, encoded.encode(stderr));
      return (
        await runNodeUpdate({
          request: { mode: 'apply' },
          targetRoot: machine.targetRoot,
          verify: verified,
          apply: async (input) => {
            input.onStage?.('install', 'started');
            throw failure;
          },
        })
      ).detail;
    };
    const detail = await answer(`${noise}\n${INSTALL_FAILURE_CODE_LINE}enospc\n`);
    expect(detail).toBe('node-update-candidate-install-failed: enospc');
    expect(detail).not.toContain('private');
    /* An installer that names no code, as every earlier version, answers as before. */
    expect(await answer(noise)).toBe('node-update-candidate-install-failed');
  },
);
