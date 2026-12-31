import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { commandText, runFiniteCommand } from '../../src/command.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

const tempRoot = temporaryRoots();
const DEVKIT_CLI_SOURCE = path.resolve(import.meta.dir, '../src/devkit-cli.ts');
const MULTICALL_SOURCE = path.resolve(
  import.meta.dir,
  '../src/node/commands/multicall-cli.ts',
);
const DoctorCheckSchema = z.object({
  id: z.string(),
  status: z.string(),
  detail: z.string(),
});
const DoctorReportSchema = z.object({
  checks: z.array(DoctorCheckSchema),
});

async function prepareCompiledHostDevkit(root: string): Promise<{
  compiledDevkit: string;
  env: { declared: Record<string, string> };
}> {
  const hostBin = path.join(root, 'host-bin');
  await mkdir(hostBin, { recursive: true });
  const compiledNode = path.join(hostBin, 'stitchdevkit-node');
  await cachedBuildBinary({
    sourceRoot: path.resolve(import.meta.dir, '../src'),
  })(MULTICALL_SOURCE, compiledNode);
  const compiledDevkit = path.join(hostBin, 'devkit');
  await symlink(compiledNode, compiledDevkit);
  return {
    compiledDevkit,
    env: {
      declared: {
        PATH: [path.dirname(process.execPath), hostBin, '/usr/bin', '/bin'].join(
          path.delimiter,
        ),
        HOME: root,
      },
    },
  };
}

describe('devkit CLI machine and workspace delegation', () => {
  test('package node_modules/.bin/devkit preserves symlink argv[0] when delegating to a multicall host devkit binary', async () => {
    const root = await tempRoot('devkit-machine-delegation-');
    const hostLib = path.join(root, 'host/lib');
    const hostBin = path.join(root, 'host/bin');
    const repo = path.join(root, 'repo');
    const repoBin = path.join(repo, 'node_modules/.bin');
    await mkdir(hostLib, { recursive: true });
    await mkdir(hostBin, { recursive: true });
    await mkdir(repoBin, { recursive: true });

    /* Stand-in for a host multicall binary: requires basename(argv[0]) === 'devkit'. */
    const multicallTarget = path.join(hostLib, 'stitchdevkit-node');
    await writeFile(
      multicallTarget,
      [
        '#!/bin/sh',
        'invoked="$(basename "$0")"',
        'if [ "$invoked" != "devkit" ]; then',
        '  printf \'unknown node command: %s\\n\' "$invoked" >&2',
        '  exit 2',
        'fi',
        'printf \'delegated:%s:%s\\n\' "$invoked" "$*"',
        'exit 0',
        '',
      ].join('\n'),
    );
    await chmod(multicallTarget, 0o755);
    await symlink(multicallTarget, path.join(hostBin, 'devkit'));

    /* Stand-in for consumer node_modules/.bin/devkit whose Bun.main sits inside node_modules. */
    const localBin = path.join(repoBin, 'devkit');
    await writeFile(
      localBin,
      [
        `#!${process.execPath}`,
        `import { runDevkitCli } from ${JSON.stringify(DEVKIT_CLI_SOURCE)};`,
        'const code = await runDevkitCli({ args: Bun.argv.slice(2), allowMachineDelegation: true });',
        'process.exit(code);',
        '',
      ].join('\n'),
    );
    await chmod(localBin, 0o755);

    const result = await runFiniteCommand({
      argv: [localBin, 'consumer-update', '.', '--check'],
      cwd: repo,
      environment: {
        declared: {
          PATH: [
            repoBin,
            hostBin,
            path.dirname(process.execPath),
            '/usr/bin',
            '/bin',
          ].join(path.delimiter),
          HOME: root,
        },
      },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 30_000,
    });

    expect(result.exitCode, commandText(result, 'stderr', { trim: false })).toBe(0);
    expect(commandText(result, 'stdout', { trim: true })).toBe(
      'delegated:devkit:consumer-update . --check',
    );
  });

  test('devkit run and queue of a project are those of the machine, unless it is older or the run has its place', async () => {
    const root = await tempRoot('devkit-machine-run-line-');
    const hostBin = path.join(root, 'host/bin');
    const repoBin = path.join(root, 'repo/node_modules/.bin');
    await mkdir(hostBin, { recursive: true });
    await mkdir(repoBin, { recursive: true });
    const localBin = path.join(repoBin, 'devkit');
    await writeFile(
      localBin,
      [
        `#!${process.execPath}`,
        `import { runDevkitCli } from ${JSON.stringify(DEVKIT_CLI_SOURCE)};`,
        'console.log(`package ${process.pid}`);',
        'process.exit(await runDevkitCli({ args: Bun.argv.slice(2), allowMachineDelegation: true }));',
        '',
      ].join('\n'),
    );
    await chmod(localBin, 0o755);
    const machine = async (version: string) => {
      await writeFile(
        path.join(hostBin, 'devkit'),
        `#!/bin/sh\nif [ "$1" = --version ]; then echo "devkit ${version}"; exit 0; fi\necho "machine $$ $*"\nexit 7\n`,
      );
      await chmod(path.join(hostBin, 'devkit'), 0o755);
    };
    const ask = async (args: string[], held: Record<string, string> = {}) => {
      const result = await runFiniteCommand({
        argv: [localBin, ...args],
        cwd: path.join(root, 'repo'),
        environment: {
          declared: {
            PATH: [repoBin, hostBin, '/usr/bin', '/bin'].join(path.delimiter),
            HOME: root,
            ...held,
          },
        },
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 * 1024 } },
        timeoutMs: 30_000,
      });
      const [first = '', ...rest] = commandText(result, 'stdout', { trim: true }).split(
        '\n',
      );
      return {
        code: result.exitCode,
        pid: first.replace('package ', ''),
        said: rest.join('\n'),
      };
    };
    const own = expect.stringContaining('Usage: devkit run --label');

    await machine(`${devkitVersion()}-dev.0123456789ab`);
    const run = await ask(['run', '--label', 'lint', '--', 'echo', 'a b']);
    /* The machine's program is this very process: nothing stands between the caller and the run. */
    expect(run.said).toBe(`machine ${run.pid} run --label lint -- echo a b`);
    expect(run.code).toBe(7);
    const queue = await ask(['queue', '--json']);
    expect(queue.said).toBe(`machine ${queue.pid} queue --json`);

    for (const name of [NODE_RUN_ENVIRONMENT, NODE_RUN_QUEUE_ENVIRONMENT])
      expect(await ask(['run', '--help'], { [name]: '{}' })).toMatchObject({
        code: 0,
        said: own,
      });
    await machine('0.1.0');
    expect(await ask(['run', '--help'])).toMatchObject({ code: 0, said: own });
  }, 120_000);

  test('compiled host devkit delegates doctor to project node_modules/stitchdevkit without crashing in $bunfs', async () => {
    const root = await tempRoot('devkit-compiled-doctor-');
    const { compiledDevkit, env } = await prepareCompiledHostDevkit(root);
    const appRepo = path.join(root, 'app-repo');
    await mkdir(path.join(appRepo, 'node_modules'), { recursive: true });
    await mkdir(path.join(appRepo, 'src'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(appRepo, 'node_modules/stitchdevkit'));
    await writeFile(
      path.join(appRepo, 'package.json'),
      JSON.stringify({
        name: 'sample-app',
        private: true,
        devDependencies: { stitchdevkit: '0.310.0' },
        scripts: { check: 'true', test: 'true', build: 'true' },
      }),
    );
    await writeFile(path.join(appRepo, 'src/index.ts'), 'export const ok = true;\n');
    await writeFile(
      path.join(appRepo, 'devkit.config.ts'),
      [
        "import { bunApi, defineApp } from 'stitchdevkit/app';",
        'export default defineApp({',
        "  id: 'sample-app',",
        "  roles: { api: bunApi({ dir: '.', entry: 'dist/index.js', health: '/health' }) },",
        '});',
        '',
      ].join('\n'),
    );
    const gitInit = await runFiniteCommand({
      argv: ['git', 'init', '-q'],
      cwd: appRepo,
      environment: env,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 15_000,
    });
    expect(gitInit.exitCode).toBe(0);

    const doctorDelegated = await runFiniteCommand({
      argv: [compiledDevkit, 'doctor', '.', '--json'],
      cwd: appRepo,
      environment: env,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 2 * 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    const doctorStderr = commandText(doctorDelegated, 'stderr', { trim: false });
    expect(doctorStderr).not.toContain('/$bunfs');
    expect(doctorStderr).not.toContain('Cannot find module');
    const doctorStdout = commandText(doctorDelegated, 'stdout', { trim: true });
    expect(
      doctorStdout,
      `exit=${doctorDelegated.exitCode} stderr=${doctorStderr}`,
    ).not.toBe('');
    const report = DoctorReportSchema.parse(JSON.parse(doctorStdout));
    expect(
      report.checks.some((check) => check.id === 'release-observation'),
      JSON.stringify(report.checks),
    ).toBe(true);
  }, 180_000);

  test('compiled host devkit delegates quality to project node_modules/stitchdevkit even without devkit.config.ts', async () => {
    const root = await tempRoot('devkit-compiled-quality-');
    const { compiledDevkit, env } = await prepareCompiledHostDevkit(root);
    const docsRepo = path.join(root, 'docs-repo');
    await mkdir(path.join(docsRepo, 'node_modules'), { recursive: true });
    await mkdir(path.join(docsRepo, 'docs/backlog/planned'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(docsRepo, 'node_modules/stitchdevkit'));
    await writeFile(
      path.join(docsRepo, 'package.json'),
      JSON.stringify({
        name: 'sample-docs',
        private: true,
        devDependencies: { stitchdevkit: '0.310.0' },
      }),
    );
    await writeFile(
      path.join(docsRepo, 'docs/backlog/planned/2026-11-05-review.md'),
      '---\ntitle: Review result\ndescription: Nobody has read the result\nstatus: planned\ncreated: 2026-11-05 12:00 +07:00\nupdated: 2026-11-05 12:00 +07:00\nparticipants:\n  - role: authored\n    harness: Harness\n    model: Model\n    at: 2026-11-05 12:00 +07:00\ncategory: ops\npriority: normal\nwaiting-on: [{who: owner, what: Review result}]\n---\n',
    );

    const qualityDelegated = await runFiniteCommand({
      argv: [compiledDevkit, 'quality', 'backlog', '.'],
      cwd: docsRepo,
      environment: env,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 2 * 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    const qualityStdout = commandText(qualityDelegated, 'stdout', { trim: false });
    const qualityStderr = commandText(qualityDelegated, 'stderr', { trim: false });
    expect(qualityStderr).not.toContain('Cannot find native binding');
    expect(qualityDelegated.exitCode, `${qualityStdout}\n${qualityStderr}`).toBe(0);

    const landDelegated = await runFiniteCommand({
      argv: [compiledDevkit, 'land', '--help'],
      cwd: docsRepo,
      environment: env,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 2 * 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    const landStderr = commandText(landDelegated, 'stderr', { trim: false });
    expect(landStderr).not.toContain('Cannot find native binding');
    expect(landDelegated.exitCode, landStderr).toBe(0);
    expect(commandText(landDelegated, 'stdout', { trim: false })).toContain('prepare');
  }, 180_000);

  test('a check that runs as the older DevKit of a project says so, and a command that DevKit lacks stays here', async () => {
    const root = await tempRoot('devkit-older-project-');
    const { compiledDevkit, env } = await prepareCompiledHostDevkit(root);
    const repo = path.join(root, 'repo');
    const installed = path.join(repo, 'node_modules/stitchdevkit');
    await mkdir(path.join(repo, 'docs'), { recursive: true });
    await mkdir(installed, { recursive: true });
    await writeFile(path.join(repo, 'package.json'), '{"name":"sample","private":true}');
    await writeFile(path.join(repo, 'docs/note.md'), '# Note\n');
    await writeFile(
      path.join(installed, 'cli.js'),
      "console.log(`project ${process.argv.slice(2).join(' ')}`);\n",
    );
    const ask = async (version: string, args: string[]) => {
      await writeFile(
        path.join(installed, 'package.json'),
        JSON.stringify({ name: 'stitchdevkit', version, bin: { devkit: 'cli.js' } }),
      );
      const result = await runFiniteCommand({
        argv: [compiledDevkit, ...args],
        cwd: repo,
        environment: env,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 * 1024 } },
        timeoutMs: 30_000,
      });
      return {
        code: result.exitCode,
        out: commandText(result, 'stdout', { trim: true }),
        err: commandText(result, 'stderr', { trim: true }),
      };
    };
    const check = ['quality', 'owner-leaks', '--json'];
    const older = await ask('0.336.0', check);
    /* The answer itself stays whole for a program that reads it. */
    expect(older).toMatchObject({ code: 0, out: 'project quality owner-leaks --json' });
    expect(older.err).toContain('runs as DevKit 0.336.0 of this project');
    expect(older.err).toContain(`this machine has ${devkitVersion()}`);
    for (const same of [devkitVersion(), `${devkitVersion()}-dev.s0123456789ab`])
      expect(await ask(same, check)).toEqual({ code: 0, out: older.out, err: '' });

    const doc = ['doc', 'check', 'docs/note.md'];
    expect((await ask('0.336.0', doc)).out).toBe('project doc check docs/note.md');
    const lacking = await ask('0.334.1', doc);
    expect(lacking.code, lacking.err).toBe(0);
    expect(lacking.out).toContain('doc check: 1 file(s) verified');
  }, 180_000);

  test('compiled host devkit handles standalone doctor on a repo without installed stitchdevkit without crashing in $bunfs', async () => {
    const root = await tempRoot('devkit-compiled-standalone-doctor-');
    const { compiledDevkit, env } = await prepareCompiledHostDevkit(root);
    const bareRepo = path.join(root, 'bare-repo');
    await mkdir(bareRepo, { recursive: true });
    await writeFile(
      path.join(bareRepo, 'package.json'),
      JSON.stringify({
        name: 'bare-app',
        private: true,
        devDependencies: { stitchdevkit: '0.310.0' },
      }),
    );
    await writeFile(
      path.join(bareRepo, 'devkit.config.ts'),
      'export default { kind: "devkit-app/v1", id: "bare-app", roles: {} };\n',
    );

    const doctorStandalone = await runFiniteCommand({
      argv: [compiledDevkit, 'doctor', '.', '--json'],
      cwd: bareRepo,
      environment: env,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 2 * 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    const bareStderr = commandText(doctorStandalone, 'stderr', { trim: false });
    expect(bareStderr).not.toContain('Cannot find module');
    expect(bareStderr).not.toContain('/$bunfs');
    const report = DoctorReportSchema.parse(
      JSON.parse(commandText(doctorStandalone, 'stdout', { trim: true })),
    );
    expect(
      report.checks.some((check) => check.id === 'release-engine'),
      JSON.stringify(report.checks),
    ).toBe(true);

    const qualityStandalone = await runFiniteCommand({
      argv: [compiledDevkit, 'quality', 'backlog', '.'],
      cwd: bareRepo,
      environment: env,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 2 * 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    const qualityBareStderr = commandText(qualityStandalone, 'stderr', { trim: false });
    expect(qualityStandalone.exitCode).toBe(1);
    expect(qualityBareStderr).toContain('quality-project-install-required');
    expect(qualityBareStderr).not.toContain('npm has a bug');

    /* Outside every project: a draft is dated and signed there, and nobody is told to install into it. */
    const drafts = path.join(root, 'drafts');
    await mkdir(drafts);
    await writeFile(path.join(drafts, 'draft.md'), '---\ntitle: A draft\n---\n\nBody.\n');
    const outside = async (...args: string[]) => {
      const answer = await runFiniteCommand({
        argv: [compiledDevkit, 'quality', ...args],
        cwd: drafts,
        environment: env,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 2 * 1024 * 1024 } },
        timeoutMs: 30_000,
      });
      return {
        code: answer.exitCode,
        out: commandText(answer, 'stdout', { trim: false }),
        err: commandText(answer, 'stderr', { trim: false }),
      };
    };
    expect(await outside('stamp', '--help')).toMatchObject({ code: 0, err: '' });
    const draftSigned = await outside(
      'stamp',
      '--created',
      '--participant',
      'role=authored,harness=Harness,model=Model,address=host-a:session-a',
      '--project',
      'sample',
      '--participant-policy',
      'own-private',
      'draft.md',
    );
    expect(draftSigned.code, draftSigned.err).toBe(0);
    expect(await Bun.file(path.join(drafts, 'draft.md')).text()).toMatch(
      /^created: .+\nupdated: .+\nparticipants:\n {2}- role: authored$/m,
    );
    const nowhere = await outside('backlog', '.');
    expect(nowhere.code).toBe(1);
    expect(nowhere.err).toContain('quality-project-required');
    expect(nowhere.err).not.toContain('bun install');

    const landStandalone = await runFiniteCommand({
      argv: [compiledDevkit, 'land', '--help'],
      cwd: bareRepo,
      environment: env,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 2 * 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    const landBareStderr = commandText(landStandalone, 'stderr', { trim: false });
    expect(landStandalone.exitCode).toBe(1);
    expect(landBareStderr).toContain('land-project-install-required');
    expect(landBareStderr).not.toContain('npm has a bug');

    /* The compiled binary carries no publisher's tool and still starts and refuses it by name. */
    const installableStandalone = await runFiniteCommand({
      argv: [compiledDevkit, 'installable', '--help'],
      cwd: bareRepo,
      environment: env,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 2 * 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    expect(installableStandalone.exitCode).toBe(1);
    expect(commandText(installableStandalone, 'stderr', { trim: false })).toContain(
      'installable-project-install-required',
    );

    /* The gate needs the same parsers. The rest of `verify` needs no manifest beside the program. */
    const verifyStandalone = async (...args: string[]) =>
      commandText(
        await runFiniteCommand({
          argv: [compiledDevkit, 'verify', ...args],
          cwd: bareRepo,
          environment: env,
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 2 * 1024 * 1024 } },
          timeoutMs: 30_000,
        }),
        'stderr',
        { trim: false },
      );
    const absentKey = absentPath(bareRepo, 'key.pem');
    const [gate, installed, signed] = await Promise.all([
      verifyStandalone('--gate'),
      verifyStandalone(),
      verifyStandalone('--signed-release', '--release-key', absentKey),
    ]);
    expect(gate).toContain('verify-project-install-required');
    expect(installed).not.toContain('$bunfs');
    expect(installed).toContain('bun.lock is missing');
    expect(signed).not.toContain('$bunfs');
    expect(signed).toContain(absentKey);

    /* Passport validation inside compiled $bunfs reports the real DevKit version, not "of an unknown version". */
    await writeFile(
      path.join(bareRepo, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/bare-app', project: 'bare-app' },
        layout: { documentationRoots: ['docs'] },
      }),
    );
    const backlogsCheck = await runFiniteCommand({
      argv: [compiledDevkit, 'doctor', '--backlogs', bareRepo, '--json'],
      cwd: bareRepo,
      environment: env,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 2 * 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    const backlogsStdout = commandText(backlogsCheck, 'stdout', { trim: true });
    expect(backlogsStdout).toContain(`read by stitchdevkit ${devkitVersion()}`);
    expect(backlogsStdout).not.toContain('of an unknown version');
  }, 180_000);
});
