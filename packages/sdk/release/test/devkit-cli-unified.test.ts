import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { codedMessage } from '../src/cli/coded-message.ts';
import { runDevkitEnvCommand } from '../src/cli/env.ts';
import {
  DevkitEnvDiffOutputSchema,
  DevkitEnvListOutputSchema,
  DevkitEnvSetOutputSchema,
  DevkitEnvUnsetOutputSchema,
} from '../src/cli/env-contract.ts';
import {
  detectAgentSignal,
  detectCliEnvironment,
  isAgentEnvironment,
} from '../src/cli/environment.ts';
import { formatCliError, suggestNextCommand } from '../src/cli/errors.ts';
import {
  collectFailedRoleLogTails,
  formatFailedRoleLogTails,
  redactSecretValues,
} from '../src/cli/failed-role-logs.ts';
import { DEVKIT_SUBCOMMANDS, DevkitCliOutputSchemas } from '../src/cli/schemas.ts';
import { ENGINE_RESERVED_ENVIRONMENT_NAMES } from '../src/contract/deployment-environment-names.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { formatReleaseResult } from '../src/release/result.ts';
import { ReleaseCommandResultSchema } from '../src/release/result-schema.ts';
import { terminalCapabilities } from '../src/terminal/terminal-presentation.ts';

const tempRoot = temporaryRoots();
const SDK_PACKAGE_JSON = path.resolve(import.meta.dir, '../../package.json');
const CANARY_SECRET = 'CANARY_SECRET_VALUE_9911';
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI escape detection
const ANSI_ESCAPE = /\x1b\[/u;

const REMOVED_LEGACY_BINS: readonly string[] = [
  'devkit-doctor',
  'devkit-verify',
  'devkit-quality',
  'devkit-update',
  'devkit-vendored',
  'devkit-run',
  'devkit-apps-install',
  'devkit-release',
  'devkit-artifact-gate',
  'devkit-land',
  'devkit-deps',
  'devkit-dev',
];

const PackageManifestSchema = z.looseObject({
  bin: z.record(z.string(), z.string()),
  exports: z.record(z.string(), z.string()),
});

describe('unified devkit binary surface', () => {
  test('packages/sdk/package.json exposes exactly bin.devkit and removes all 12 legacy devkit-* bins', async () => {
    const manifest = PackageManifestSchema.parse(
      JSON.parse(await readFile(SDK_PACKAGE_JSON, 'utf8')),
    );
    expect(manifest.bin).toEqual({ devkit: './release/src/devkit-cli.ts' });
    for (const removed of REMOVED_LEGACY_BINS) {
      expect(manifest.bin[removed]).toBeUndefined();
    }
    expect(manifest.exports['./cli']).toBe('./release/src/cli/index.ts');
  });

  test('devkit --help lists all unified subcommands and every legacy command dispatches under devkit <subcommand>', async () => {
    let helpOut = '';
    let helpErr = '';
    const code = await runDevkitCli({
      args: ['--help'],
      env: { CI: '1' },
      stdout: (text) => {
        helpOut += text;
      },
      stderr: (text) => {
        helpErr += text;
      },
    });
    expect(code).toBe(0);
    expect(helpErr).toBe('');
    for (const name of [
      'setup',
      'deploy',
      'releases',
      'rollback',
      'env',
      'bind',
      'explain',
      'check',
      'launch-diff',
      'release',
      'dev',
      'process',
      'run',
      'doctor',
      'verify',
      'quality',
      'vendored',
      'preview',
      'artifact-gate',
      'land',
      'deps',
      'status',
      'update',
      'queue',
      'release-history',
      'settings',
      'apps',
      'apps-install',
    ]) {
      expect(helpOut).toContain(name);
    }

    const helpProbes: Array<{ args: string[]; expectText: string }> = [
      { args: ['doctor', '--help'], expectText: 'devkit doctor' },
      { args: ['verify', '--help'], expectText: 'devkit verify' },
      { args: ['quality', 'gate-status', '--help'], expectText: 'gate-status' },
      { args: ['quality', 'stamp', '--help'], expectText: '--participant-policy' },
      { args: ['vendored', '--help'], expectText: 'devkit vendored' },
      { args: ['preview', '--help'], expectText: 'devkit preview add' },
      { args: ['run', '--help'], expectText: 'devkit run' },
      { args: ['apps-install', '--help'], expectText: 'Usage:' },
      { args: ['apps', '--help'], expectText: 'Commands:' },
      { args: ['artifact-gate', '--help'], expectText: 'devkit artifact-gate' },
      { args: ['land', '--help'], expectText: 'Usage:' },
      { args: ['deps', '--help'], expectText: 'Usage:' },
      { args: ['dev', '--help'], expectText: 'Usage:' },
      { args: ['process', '--help'], expectText: 'devkit process' },
      { args: ['env', '--help'], expectText: 'Usage: devkit env' },
      {
        args: ['setup', '--help'],
        expectText:
          '  5. deploy      run target gates, build, activate, and verify (with productRelease, run `devkit verify --gate .` first)',
      },
      { args: ['settings', '--help'], expectText: 'devkit settings' },
      { args: ['queue', '--help'], expectText: 'usage: devkit queue' },
      {
        args: ['release-history', '--help'],
        expectText: 'usage: devkit release-history',
      },
    ];
    for (const probe of helpProbes) {
      let out = '';
      let err = '';
      const exitCode = await runDevkitCli({
        args: probe.args,
        env: { CI: '1' },
        stdout: (text) => {
          out += text;
        },
        stderr: (text) => {
          err += text;
        },
      });
      expect(exitCode, `${probe.args.join(' ')} stderr: ${err}`).toBe(0);
      expect(out).toContain(probe.expectText);
      if (probe.args[0] === 'setup') expect(out).not.toContain('devkit-verify');
      expect(ANSI_ESCAPE.test(out + err)).toBe(false);
    }
  });
});

describe('devkit env zero-echo secret safety and exact 0600 mode', () => {
  test('list, set (arg/stdin/from-file), unset and diff never emit CANARY_SECRET_VALUE_9911 and enforce 0600', async () => {
    const root = await tempRoot('devkit-env-canary-');
    const envFile = path.join(root, 'secrets', 'production.env');
    const fromFile = path.join(root, 'incoming.env');
    const nodeFile = path.join(root, 'node.env');
    await writeFile(fromFile, `FILE_TOKEN=${CANARY_SECRET}\n`);
    await writeFile(
      nodeFile,
      `API_TOKEN=${CANARY_SECRET}\nEXTRA_NODE_ONLY=${CANARY_SECRET}\n`,
    );

    const runEnv = async (
      args: string[],
      extra?: Parameters<typeof runDevkitEnvCommand>[0]['readStdin'],
    ) => {
      const lines: string[] = [];
      const code = await runDevkitEnvCommand({
        cwd: root,
        args,
        ...(extra ? { readStdin: extra } : {}),
        write: (line) => lines.push(line),
      });
      const text = lines.join('\n');
      expect(text).not.toContain(CANARY_SECRET);
      return { code, text };
    };

    // 1. set via KEY=VALUE (human and --json)
    const setArg = await runEnv([
      'set',
      `API_TOKEN=${CANARY_SECRET}`,
      `DB_URL=${CANARY_SECRET}`,
      '--file',
      envFile,
      '--json',
    ]);
    expect(setArg.code).toBe(0);
    const setParsed = DevkitEnvSetOutputSchema.parse(JSON.parse(setArg.text));
    expect(setParsed.mode).toBe('0600');
    expect(setParsed.addedKeys).toEqual(['API_TOKEN', 'DB_URL']);
    expect((await stat(envFile)).mode & 0o777).toBe(0o600);
    // Positive control: value was actually written to disk
    expect(await readFile(envFile, 'utf8')).toContain(CANARY_SECRET);

    // 2. set via KEY --stdin
    const setStdin = await runEnv(
      ['set', 'STDIN_SECRET', '--stdin', '--file', envFile, '--json'],
      async () => `${CANARY_SECRET}\n`,
    );
    expect(setStdin.code).toBe(0);
    expect(DevkitEnvSetOutputSchema.parse(JSON.parse(setStdin.text)).addedKeys).toEqual([
      'STDIN_SECRET',
    ]);
    expect((await stat(envFile)).mode & 0o777).toBe(0o600);

    // 3. set via --from-file
    const setFrom = await runEnv([
      'set',
      '--from-file',
      fromFile,
      '--file',
      envFile,
      '--json',
    ]);
    expect(setFrom.code).toBe(0);
    expect(DevkitEnvSetOutputSchema.parse(JSON.parse(setFrom.text)).addedKeys).toEqual([
      'FILE_TOKEN',
    ]);
    expect((await stat(envFile)).mode & 0o777).toBe(0o600);

    // 4. list (both human and --json)
    const listHuman = await runEnv(['list', '--file', envFile]);
    expect(listHuman.code).toBe(0);
    expect(listHuman.text).toContain('API_TOKEN');
    expect(listHuman.text).toContain('STDIN_SECRET');

    const listJson = await runEnv(['list', '--file', envFile, '--json']);
    expect(listJson.code).toBe(0);
    const listParsed = DevkitEnvListOutputSchema.parse(JSON.parse(listJson.text));
    expect(listParsed.keys).toEqual([
      'API_TOKEN',
      'DB_URL',
      'FILE_TOKEN',
      'STDIN_SECRET',
    ]);

    // 5. diff (local file vs node file — names only)
    const diffJson = await runEnv([
      'diff',
      '--file',
      envFile,
      '--node-file',
      nodeFile,
      '--json',
    ]);
    expect(diffJson.code).toBe(1);
    const diffParsed = DevkitEnvDiffOutputSchema.parse(JSON.parse(diffJson.text));
    expect(diffParsed.present).toEqual(['API_TOKEN']);
    expect(diffParsed.missingOnNode).toEqual(['DB_URL', 'FILE_TOKEN', 'STDIN_SECRET']);
    expect(diffParsed.extraOnNode).toEqual(['EXTRA_NODE_ONLY']);
    expect(diffParsed.inSync).toBe(false);

    const diffHuman = await runEnv(['diff', '--file', envFile, '--node-file', nodeFile]);
    expect(diffHuman.code).toBe(1);
    expect(diffHuman.text).toContain('missing on node:');
    expect(diffHuman.text).toContain('Next: devkit env set');

    // 6. unset preserves 0600 and never echoes values
    const unsetJson = await runEnv([
      'unset',
      'DB_URL',
      'NEVER_EXISTED',
      '--file',
      envFile,
      '--json',
    ]);
    expect(unsetJson.code).toBe(0);
    const unsetParsed = DevkitEnvUnsetOutputSchema.parse(JSON.parse(unsetJson.text));
    expect(unsetParsed.removedKeys).toEqual(['DB_URL']);
    expect(unsetParsed.absentKeys).toEqual(['NEVER_EXISTED']);
    expect(unsetParsed.mode).toBe('0600');
    expect((await stat(envFile)).mode & 0o777).toBe(0o600);

    // 7. subprocess check through `devkit env` CLI verifying stdout + stderr both have zero canary
    const devkitEntry = path.resolve(import.meta.dir, '../src/devkit-cli.ts');
    for (const subArgs of [
      ['env', 'set', `SUBPROC_KEY=${CANARY_SECRET}`, '--file', envFile],
      ['env', 'list', '--file', envFile, '--json'],
      ['env', 'diff', '--file', envFile, '--node-file', nodeFile, '--json'],
      ['env', 'unset', 'SUBPROC_KEY', '--file', envFile, '--json'],
    ]) {
      const res = await runProcess([process.execPath, devkitEntry, ...subArgs], root);
      expect(res.stdout).not.toContain(CANARY_SECRET);
      expect(res.stderr).not.toContain(CANARY_SECRET);
    }

    // 8. refuses symlinks and reserved engine keys
    const linkTarget = path.join(root, 'link.env');
    await symlink(envFile, linkTarget);
    await expect(
      runDevkitEnvCommand({
        cwd: root,
        args: ['set', 'SAFE_KEY=ok', '--file', linkTarget],
      }),
    ).rejects.toThrow('env-file-symlink-refused');
    const reservedKey =
      ENGINE_RESERVED_ENVIRONMENT_NAMES[0] ?? 'STITCHDEVKIT_ACTIVATION_CONTEXT_FILE';
    await expect(
      runDevkitEnvCommand({
        cwd: root,
        args: ['set', `${reservedKey}=reserved`, '--file', envFile],
      }),
    ).rejects.toThrow('env-key-reserved');
  });
});

describe('agent detection, actionable Next errors and failed role log tails', () => {
  test('auto-detects active coding-agent session markers, CI, NO_COLOR and non-TTY while ignoring static vendor config variables', async () => {
    const cleanTty = detectCliEnvironment({
      env: {},
      stdinTty: true,
      stdoutTty: true,
      term: 'xterm-256color',
      noColor: null,
    });
    expect(cleanTty).toEqual({
      agent: false,
      agentSignal: null,
      ci: false,
      interactive: true,
      color: true,
    });

    const staticUserConfigEnvs: Array<Record<string, string>> = [
      { CODEX_APP_SERVER_USE_LOCAL_DAEMON: '1' },
      { CODEX_HOME: '/tmp/codex-home' },
      { CODEX_SQLITE_HOME: '/tmp/codex-sqlite' },
      { CODEX_API_KEY: 'test-placeholder' },
      { CODEX_APP_SERVER_USE_LOCAL_DAEMON: '1', CODEX_HOME: '/tmp/codex-home' },
      { ANTIGRAVITY_APP_DATA_DIR: '/tmp/antigravity-data' },
      { ANTIGRAVITY_EDITOR_APP_ROOT: '/opt/editor' },
      { ANTIGRAVITY_VSCODE_HOST: '1' },
      { CODEX_CUSTOM_SETTING: '1', ANTIGRAVITY_CUSTOM_SETTING: '1' },
      { CODEX_CI: '0', CODEX_THREAD_ID: '', ANTIGRAVITY_AGENT: 'false' },
    ];
    for (const env of staticUserConfigEnvs) {
      expect(detectAgentSignal(env)).toBeNull();
      expect(isAgentEnvironment(env)).toBe(false);
      expect(
        detectCliEnvironment({
          env,
          stdinTty: true,
          stdoutTty: true,
          term: 'xterm-256color',
          noColor: null,
        }),
      ).toEqual({
        agent: false,
        agentSignal: null,
        ci: false,
        interactive: true,
        color: true,
      });
      expect(
        terminalCapabilities({
          env,
          stdinTty: true,
          stdoutTty: true,
          term: 'xterm-256color',
          noColor: null,
        }),
      ).toEqual({
        interactive: true,
        color: true,
      });
    }

    const agentEnvs: Array<Record<string, string>> = [
      { CI: '1' },
      { CLAUDECODE: '1' },
      { CLAUDE_CODE_ENTRYPOINT: 'cli' },
      { CODEX_THREAD_ID: 'thread-abc' },
      { CODEX_SESSION_ID: 'session-abc' },
      { CODEX_SANDBOX: 'seatbelt' },
      { CODEX_SANDBOX_NETWORK_DISABLED: '1' },
      { CODEX_CI: '1' },
      { CODEX_NON_INTERACTIVE: '1' },
      { CODEX_TOOL_CALL_ID: 'call-123' },
      { CODEX_MANAGED_BY_NPM: '1' },
      { CODEX_MANAGED_BY_BUN: '1' },
      { CODEX_MANAGED_BY_PNPM: '1' },
      { CODEX_MANAGED_BY_VITE_PLUS: '1' },
      { ANTIGRAVITY_AGENT: '1' },
      { ANTIGRAVITY_CONVERSATION_ID: 'conv-123' },
      { ANTIGRAVITY_ROOT_CONVERSATION_ID: 'conv-root-123' },
      { ANTIGRAVITY_TRAJECTORY_ID: 'traj-123' },
      { AGY_CONVERSATION_ID: 'conv-456' },
      { OPENCODE: '1' },
      { OPENCODE_SESSION_ID: 'ses_abc123' },
      { AI_AGENT: '1' },
      { DEVKIT_NON_INTERACTIVE: '1' },
      { CODEX_APP_SERVER_USE_LOCAL_DAEMON: '1', CODEX_THREAD_ID: 'thread-mixed' },
      { NO_COLOR: '1' },
    ];
    for (const env of agentEnvs) {
      const detected = detectCliEnvironment({
        env,
        stdinTty: true,
        stdoutTty: true,
        term: 'xterm-256color',
        noColor: 'NO_COLOR' in env ? env.NO_COLOR : null,
      });
      expect(detected.color).toBe(false);
      expect(detected.interactive).toBe(false);
      if (!('NO_COLOR' in env) && !('CI' in env)) {
        expect(detected.agent).toBe(true);
        expect(detected.agentSignal).not.toBeNull();
        expect(detected.agentSignal).not.toBe('CODEX_APP_SERVER_USE_LOCAL_DAEMON');
      }
      const caps = terminalCapabilities({
        env,
        stdinTty: true,
        stdoutTty: true,
        term: 'xterm-256color',
        noColor: 'NO_COLOR' in env ? env.NO_COLOR : null,
      });
      expect(caps.color).toBe(false);
      expect(caps.interactive).toBe(false);

      let out = '';
      let err = '';
      await runDevkitCli({
        args: ['--help'],
        env,
        stdout: (t) => {
          out += t;
        },
        stderr: (t) => {
          err += t;
        },
      });
      expect(ANSI_ESCAPE.test(out + err)).toBe(false);

      let appsOut = '';
      let appsErr = '';
      await runHostAppsCli({
        args: ['--help'],
        env,
        isTTY: true,
        term: 'xterm-256color',
        write: (t) => {
          appsOut += t;
        },
        stderr: (t) => {
          appsErr += t;
        },
      });
      expect(ANSI_ESCAPE.test(appsOut + appsErr)).toBe(false);
    }

    expect(isAgentEnvironment({ CLAUDECODE: '1' })).toBe(true);
    expect(isAgentEnvironment({ CODEX_THREAD_ID: 'abc' })).toBe(true);
    expect(isAgentEnvironment({ CODEX_SANDBOX: 'seatbelt' })).toBe(true);
    expect(isAgentEnvironment({ ANTIGRAVITY_AGENT: '1' })).toBe(true);
    expect(isAgentEnvironment({ ANTIGRAVITY_CONVERSATION_ID: 'conv-1' })).toBe(true);
    expect(isAgentEnvironment({ CODEX_APP_SERVER_USE_LOCAL_DAEMON: '1' })).toBe(false);
    expect(isAgentEnvironment({ CODEX_HOME: '/tmp/codex' })).toBe(false);
    expect(isAgentEnvironment({ ANTIGRAVITY_APP_DATA_DIR: '/tmp/ag' })).toBe(false);
    expect(isAgentEnvironment({})).toBe(false);
  });

  test('CLI errors include actionable Next: devkit ... hints', async () => {
    const emptyRoot = await tempRoot('devkit-error-next-');

    let unknownErr = '';
    const unknownCode = await runDevkitCli({
      args: ['nonexistent-subcommand'],
      cwd: emptyRoot,
      env: { CI: '1' },
      stdout: () => {},
      stderr: (text) => {
        unknownErr += text;
      },
    });
    expect(unknownCode).not.toBe(0);
    expect(unknownErr).toContain('Next: devkit --help');

    let missingDeclErr = '';
    const missingDeclCode = await runDevkitCli({
      args: ['release', 'check'],
      cwd: emptyRoot,
      env: { CI: '1' },
      stdout: () => {},
      stderr: (text) => {
        missingDeclErr += text;
      },
    });
    expect(missingDeclCode).toBe(1);
    expect(missingDeclErr).toContain('release-declaration-missing');
    expect(missingDeclErr).toContain('Next: devkit doctor');

    const formatted = formatCliError({
      command: 'deploy',
      message: 'deployment-binding-missing: app/production is bound to no node',
      nextCommand: suggestNextCommand(
        'deploy',
        new Error('deployment-binding-missing: app/production is bound to no node'),
      ),
    });
    expect(formatted).toContain('Next: devkit bind production --node <ssh-alias>');
  });

  test('failed role log tail captures bounded redacted output and surfaces immediately in formatReleaseResult', async () => {
    const root = await tempRoot('devkit-failed-role-logs-');
    const logsDir = path.join(root, 'state/logs');
    await mkdir(logsDir, { recursive: true });
    const errLog = path.join(logsDir, 'api-error.log');
    const filler = Array.from({ length: 50 }, (_, idx) => `boot line ${idx + 1}`).join(
      '\n',
    );
    await writeFile(
      errLog,
      `${filler}\nFatal boot error: listen EADDRINUSE with token ${CANARY_SECRET}\n`,
    );

    const fakeProject = {
      processes: [
        {
          name: 'api',
          cwd: '.',
          executable: 'dist/api.js',
          outputs: ['dist'],
          runtimeStatePaths: [],
          stateRootEnv: [],
          statePathsEnv: {},
          portEnv: [],
          logs: {
            out: 'logs/api-out.log',
            error: 'logs/api-error.log',
            combined: 'logs/api.log',
          },
        },
      ],
      processSupervisor: {},
    };
    const tails = await collectFailedRoleLogTails({
      project: fakeProject,
      stateRoot: path.join(root, 'state'),
      privateEnvironment: { API_TOKEN: CANARY_SECRET },
    });
    expect(tails).toHaveLength(1);
    expect(tails[0]?.role).toBe('api');
    expect(tails[0]?.truncated).toBe(true);
    expect(tails[0]?.lines.length).toBeLessThanOrEqual(40);
    const joined = tails[0]?.lines.join('\n') ?? '';
    expect(joined).toContain('Fatal boot error: listen EADDRINUSE');
    expect(joined).toContain('[REDACTED]');
    expect(joined).not.toContain(CANARY_SECRET);
    expect(redactSecretValues(`leaked=${CANARY_SECRET}`, { SECRET: CANARY_SECRET })).toBe(
      'leaked=[REDACTED]',
    );

    const renderedTails = formatFailedRoleLogTails(tails).join('\n');
    expect(renderedTails).toContain('role log    api (error-log');
    expect(renderedTails).not.toContain(CANARY_SECRET);

    const now = new Date().toISOString();
    const failedResult = ReleaseCommandResultSchema.parse({
      schemaVersion: 4,
      command: 'deploy',
      status: 'failed',
      sha: 'a'.repeat(40),
      transport: 'local',
      runId: 'local-1',
      startedAt: now,
      finishedAt: now,
      durationMs: 100,
      orchestration: [],
      unattributedOrchestration: [],
      stages: [],
      cleanup: null,
      freshVerification: null,
      verificationOperations: [],
      activationOperations: [],
      plan: null,
      candidate: null,
      processActions: {},
      processDecisions: {},
      serviceAvailability: {
        status: 'not-measured',
        reason: 'test fixture',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      publication: null,
      probes: {},
      reportPaths: [],
      slo: null,
      failure: {
        kind: 'runtime-error',
        stage: 'verify',
        detail: 'health probe failed for api',
        failedRoleLogs: tails,
      },
      buildCaches: [],
    });
    const renderedFailure = formatReleaseResult(failedResult);
    expect(renderedFailure).toContain('role log    api (error-log');
    expect(renderedFailure).toContain('Fatal boot error: listen EADDRINUSE');
    expect(renderedFailure).not.toContain(CANARY_SECRET);
    expect(renderedFailure).toContain('Next: devkit rollback');
  });
});

test('a refusal says its code once, also when its message begins with the code', () => {
  const code = 'demo-refused';
  expect(codedMessage({ code, message: 'demo-refused: the reason' })).toBe(
    'demo-refused: the reason',
  );
  expect(codedMessage({ code, message: 'demo-refused' })).toBe('demo-refused');
  expect(codedMessage({ code, message: 'the reason' })).toBe('demo-refused: the reason');
});

describe('published DevkitCliOutputSchemas cover every subcommand', () => {
  test('every subcommand in DEVKIT_SUBCOMMANDS has a Zod schema and live --json outputs pass validation', async () => {
    const root = await tempRoot('devkit-schemas-check-');
    const envFile = path.join(root, '.env');
    await writeFile(envFile, 'DEMO_KEY=1\n');
    const etcDir = path.join(root, 'etc/stitchdevkit');
    await mkdir(etcDir, { recursive: true });
    await writeFile(
      path.join(etcDir, 'profile.json'),
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'dev',
        stateRoot: path.join(root, 'var/lib/stitchdevkit/apps'),
      })}\n`,
    );

    expect(DEVKIT_SUBCOMMANDS.length).toBeGreaterThanOrEqual(25);
    for (const name of DEVKIT_SUBCOMMANDS) {
      const schema = DevkitCliOutputSchemas[name];
      expect(schema).toBeDefined();
      expect(typeof schema.safeParse).toBe('function');
    }

    const captureJson = async (args: string[]) => {
      let out = '';
      let err = '';
      const code = await runDevkitCli({
        args,
        cwd: root,
        env: { CI: '1' },
        location: { targetRoot: root },
        stdout: (t) => {
          out += t;
        },
        stderr: (t) => {
          err += t;
        },
      });
      return { code, out, err };
    };

    const checks: Array<{
      subcommand: keyof typeof DevkitCliOutputSchemas;
      args: string[];
    }> = [
      { subcommand: 'status', args: ['status', '--json'] },
      { subcommand: 'source', args: ['source', '--json'] },
      { subcommand: 'resume', args: ['resume', '--json'] },
      { subcommand: 'stand-pauses', args: ['stand-pauses', '--json'] },
      { subcommand: 'doctor', args: ['doctor', root, '--json'] },
      { subcommand: 'env', args: ['env', 'list', '--file', envFile, '--json'] },
      {
        subcommand: 'settings',
        args: ['settings', '--json'],
      },
      { subcommand: 'dependency-store', args: ['dependency-store', root, '--json'] },
      { subcommand: 'restore', args: ['restore', root, '--json'] },
    ];

    for (const check of checks) {
      const res = await captureJson(check.args);
      expect(
        res.out.trim().length > 0,
        `${check.subcommand} produced empty stdout (exit ${res.code}): stderr=${res.err}`,
      ).toBe(true);
      const parsedJson = JSON.parse(res.out);
      const result = DevkitCliOutputSchemas[check.subcommand].safeParse(parsedJson);
      expect(
        result.success,
        `${check.subcommand} schema error: ${result.success ? '' : result.error.message}\nstdout: ${res.out}`,
      ).toBe(true);
    }

    // Negative control: invalid payload is rejected by strict schemas
    expect(DevkitCliOutputSchemas.releases.safeParse({ wrong: true }).success).toBe(
      false,
    );
    expect(DevkitCliOutputSchemas.rollback.safeParse({ wrong: true }).success).toBe(
      false,
    );
    expect(DevkitCliOutputSchemas.env.safeParse({ wrong: true }).success).toBe(false);
    expect(DevkitCliOutputSchemas.setup.safeParse({ wrong: true }).success).toBe(false);
  });
});
