import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createPm2HostAppsOperator } from '../src/host-apps/pm2/adapter.ts';
import { inspectPm2HostProcesses } from '../src/host-apps/pm2/process.ts';
import { bindPm2ProcessScope } from '../src/host-apps/pm2/scope.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { passportProjectOf } from '../src/product/passport-project.ts';
import { pm2OperatorFixture } from './fixtures/pm2-scoped-capture.ts';

/*
 * An observed PM2 process was identified by a digest of its name, so the four processes of one
 * project were four projects named `pm2-<digest>` and nothing tied them to the project's runs,
 * although the directory each runs in declares the project in its passport.
 */

const tempRoot = temporaryRoots();

const profile = HostAppsProfileSchema.parse({
  schema: 'host-apps-profile/v1',
  mode: 'pm2',
  nodeId: 'NODE-ALPHA',
  environment: 'development',
  stateRoot: '/srv/example/apps/state',
});

function processAt(name: string, pmId: number, cwd: string, status = 'online') {
  return {
    name,
    pid: status === 'online' ? 400 + pmId : 0,
    pm_id: pmId,
    monit: { memory: 1_048_576, cpu: 1 },
    pm2_env: { status, restart_time: 0, pm_uptime: 1_790_000_000_000, pm_cwd: cwd },
  };
}

async function passport(directory: string, identity: Record<string, string>) {
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, '.passport.json'),
    JSON.stringify({ schemaVersion: 1, identity }),
  );
}

describe('an observed PM2 process', () => {
  test('carries the project its directory declares, and every process of the project the same one', async () => {
    const root = await tempRoot('pm2-passport-');
    const chat = path.join(root, 'chat');
    const site = path.join(root, 'site');
    const bare = path.join(root, 'bare');
    await passport(chat, { repositoryId: 'owner/chat-bot', project: 'chat' });
    await passport(site, { repositoryId: 'owner/site' });
    await mkdir(path.join(chat, 'packages/backend'), { recursive: true });
    await mkdir(bare, { recursive: true });
    const processes = [
      processAt('chat-backend', 1, path.join(chat, 'packages/backend')),
      processAt('chat-frontend', 2, chat),
      processAt('chat-bench', 3, chat, 'stopped'),
      processAt('site-web', 4, site),
      processAt('bare-worker', 5, bare),
    ];
    const snapshot = await pm2OperatorFixture({
      profile,
      capture: async () => ({
        exitCode: 0,
        stdout: JSON.stringify(processes),
        stderr: '',
      }),
    }).snapshot();
    const byAlias = Object.fromEntries(
      snapshot.rows.map((row) => [
        row.alias,
        { project: row.identity.projectId, state: row.state },
      ]),
    );
    expect(byAlias['chat-backend']).toEqual({ project: 'chat', state: 'running' });
    expect(byAlias['chat-frontend']).toEqual({ project: 'chat', state: 'running' });
    /* PM2 holds it and it does not run: stopped, not missing. */
    expect(byAlias['chat-bench']).toEqual({ project: 'chat', state: 'stopped' });
    /* A passport that names only its repository: the repository's name part is the key. */
    expect(byAlias['site-web']?.project).toBe('site');
    /* No passport: the digest stays, as before. */
    expect(byAlias['bare-worker']?.project).toMatch(/^pm2-[0-9a-f]{16}$/);
    /* Processes of one project stay apart by their target. */
    expect(new Set(snapshot.rows.map((row) => row.selector)).size).toBe(5);
  });

  test('a passport that cannot be read names no project, rather than a guessed one', async () => {
    const root = await tempRoot('pm2-passport-');
    await writeFile(path.join(root, '.passport.json'), '{ not json');
    expect(await passportProjectOf(root)).toBeNull();
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({ identity: { repositoryId: 'owner/Not_A_Key' } }),
    );
    expect(await passportProjectOf(root)).toBeNull();
  });

  test('a pipe in the passport location cannot block project attribution', async () => {
    const root = await tempRoot('pm2-passport-pipe-');
    await requireProcess(['mkfifo', '.passport.json'], root, { timeoutMs: 2_000 });
    expect(await passportProjectOf(root)).toBeNull();
  }, 5_000);

  test('processes from different PM2 scopes in the same passport project with the same pm_id keep distinct selectors and resolve unambiguously', async () => {
    const osUid = process.getuid?.();
    if (osUid === undefined) throw new Error('Test requires native POSIX uid');
    const root = await tempRoot('pm2-passport-multiscope-');
    const chat = path.join(root, 'chat');
    await passport(chat, { repositoryId: 'owner/chat-bot', project: 'chat' });
    const alphaScope = { managerScope: path.join(root, 'pm2-alpha'), osUid };
    const betaScope = { managerScope: path.join(root, 'pm2-beta'), osUid };
    let alphaPid = 500;
    let betaPid = 600;
    const restartedScopes: string[] = [];
    const operator = createPm2HostAppsOperator({
      profile,
      sleep: async () => undefined,
      inventory: async () => {
        const parsed = inspectPm2HostProcesses([
          { ...processAt('chat-api', 0, chat), pid: alphaPid },
          { ...processAt('chat-api', 0, chat), pid: betaPid },
        ]);
        const [first, second] = parsed.processes;
        if (!first || !second) throw new Error('Expected two parsed PM2 processes');
        return {
          status: 'ok',
          processes: [
            bindPm2ProcessScope(first, alphaScope),
            bindPm2ProcessScope(second, betaScope),
          ],
          rejected: [],
          scopes: [alphaScope, betaScope],
        };
      },
      capture: async (command) => {
        if (command.args[0] === 'restart') {
          const pm2Home = command.env?.PM2_HOME ?? '';
          restartedScopes.push(pm2Home);
          if (pm2Home === alphaScope.managerScope) alphaPid += 1;
          else if (pm2Home === betaScope.managerScope) betaPid += 1;
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    });

    const snapshot = await operator.snapshot();
    expect(snapshot.outcome).toBe('ok');
    expect(snapshot.rows).toHaveLength(2);
    const alphaRow = snapshot.rows.find(
      (row) =>
        row.instance?.kind === 'pm2' &&
        row.instance.scope?.managerScope === alphaScope.managerScope,
    );
    const betaRow = snapshot.rows.find(
      (row) =>
        row.instance?.kind === 'pm2' &&
        row.instance.scope?.managerScope === betaScope.managerScope,
    );
    if (!alphaRow || !betaRow) throw new Error('Expected rows for both PM2 scopes');
    expect(alphaRow.identity.projectId).toBe('chat');
    expect(betaRow.identity.projectId).toBe('chat');
    expect(alphaRow.identity.targetId).not.toBe(betaRow.identity.targetId);
    expect(alphaRow.selector).not.toBe(betaRow.selector);

    /* Bare alias stays ambiguous across both scopes. */
    expect((await operator.restart('chat-api')).status).toBe('ambiguous-target');
    expect(restartedScopes).toEqual([]);

    /* Exact selector targets only the chosen scope without ambiguity. */
    expect((await operator.restart(alphaRow.selector)).status).toBe('restarted');
    expect(restartedScopes).toEqual([alphaScope.managerScope]);
    expect((await operator.restart(betaRow.selector)).status).toBe('restarted');
    expect(restartedScopes).toEqual([alphaScope.managerScope, betaScope.managerScope]);
  });

  test('the daemon is named once: in the target of a passport project, in the project of a process without one', async () => {
    const osUid = process.getuid?.();
    if (osUid === undefined) throw new Error('Test requires native POSIX uid');
    const root = await tempRoot('pm2-passport-target-');
    const chat = path.join(root, 'chat');
    const bare = path.join(root, 'bare');
    await passport(chat, { repositoryId: 'owner/chat-bot', project: 'chat' });
    await mkdir(bare, { recursive: true });
    const scope = { managerScope: path.join(root, 'pm2-home'), osUid };
    const operator = createPm2HostAppsOperator({
      profile,
      sleep: async () => undefined,
      inventory: async () => {
        const parsed = inspectPm2HostProcesses([
          processAt('chat-api', 0, chat),
          processAt('bare-worker', 1, bare),
        ]);
        return {
          status: 'ok',
          processes: parsed.processes.map((entry) => bindPm2ProcessScope(entry, scope)),
          rejected: [],
          scopes: [scope],
        };
      },
      capture: async () => ({ exitCode: 1, stdout: '', stderr: 'unexpected' }),
    });
    const rows = (await operator.snapshot()).rows;
    const passportRow = rows.find((row) => row.alias === 'chat-api');
    const bareRow = rows.find((row) => row.alias === 'bare-worker');
    expect(passportRow?.identity.projectId).toBe('chat');
    expect(passportRow?.identity.targetId).toMatch(/^pm2-[0-9a-f]{16}-0$/);
    /* No passport: the selector a node has always shown for it, on one daemon or on several. */
    expect(bareRow?.identity.projectId).toMatch(/^pm2-[0-9a-f]{16}$/);
    expect(bareRow?.identity.targetId).toBe('pm2-1');
  });
});
