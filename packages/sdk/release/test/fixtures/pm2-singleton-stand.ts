import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import type { StopExitPolicy } from '../../src/contract/stop-exit-policy.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import type { ProcessActivationResult } from '../../src/process/process-activation.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createReleaseFixture } from '../project-fixture.ts';

/*
 * A lock file stands in for the external session a token allows. A second holder exits, so its
 * `refused` event and the holder's journal expose overlap without any token or network access.
 */
export const POLICY: StopExitPolicy = {
  kind: 'signal-exit-code',
  codes: [130, 143],
};
export const STOP_TIMEOUT_MS = 2_500;
const RESOURCE = 'telegram-polling:fixture';
const DRAIN_MS = 600;

export interface SingletonEvent {
  kind: 'acquired' | 'draining' | 'released' | 'refused';
  sha: string;
  pid: number;
  at: number;
}

function botSource(stateRoot: string): string {
  return `
const fs = require('node:fs');
const path = require('node:path');
const state = ${JSON.stringify(stateRoot)};
const sha = process.env.DEVKIT_RELEASE_SHA ?? process.env.LEGACY_NAME;
const lock = path.join(state, 'resource.lock');
const journal = path.join(state, 'journal.jsonl');
const note = (kind, extra) => fs.appendFileSync(journal, JSON.stringify({ kind, sha, pid: process.pid, at: Date.now(), ...extra }) + '\\n');
const flag = (name) => fs.existsSync(path.join(state, name));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
for (;;) {
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); break; }
  catch {
    const holder = Number(fs.readFileSync(lock, 'utf8'));
    if (alive(holder)) { note('refused', { holder }); process.exit(1); }
    fs.rmSync(lock, { force: true });
  }
}
note('acquired');
fs.writeFileSync(path.join(state, 'ready-' + sha), 'ready');
let leaving = false;
const leave = async (signal) => {
  if (leaving || flag('stuck')) return;
  leaving = true;
  note('draining', { signal });
  await Bun.sleep(Number(fs.readFileSync(path.join(state, 'drain-ms'), 'utf8')));
  note('released');
  fs.rmSync(lock, { force: true });
  process.exit(flag('bad-exit') ? 1 : signal === 'SIGINT' ? 130 : 143);
};
process.on('SIGINT', () => leave('SIGINT'));
process.on('SIGTERM', () => leave('SIGTERM'));
setInterval(() => {}, 1000);
`;
}

export async function createSingletonStand(
  declared: boolean,
  timeoutDeclared = declared,
  options: { unselectedTimeout?: boolean } = {},
) {
  const fixture = await createReleaseFixture();
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  await writeFile(path.join(stateRoot, 'drain-ms'), String(DRAIN_MS));
  const releases = [fixture.sha, 'b'.repeat(40), 'c'.repeat(40)];
  const supervisor = createPm2Supervisor();
  const bot = {
    name: 'bot',
    cwd: '.',
    executable: 'bot.js',
    interpreter: process.execPath,
    outputs: ['bot.js'],
    stateRootEnv: [],
    ...(timeoutDeclared ? { stopTimeoutMs: STOP_TIMEOUT_MS } : {}),
    ...(declared ? { exclusiveResource: RESOURCE, stopExitPolicy: POLICY } : {}),
    logs: {
      out: 'logs/bot-out',
      error: 'logs/bot-error',
      combined: 'logs/bot-combined',
    },
  };
  const project = defineReleaseProject({
    ...fixture.project,
    processSupervisor: supervisor,
    processes: [
      bot,
      ...(options.unselectedTimeout
        ? [
            {
              name: 'unselected',
              cwd: '.',
              executable: 'bot.js',
              interpreter: process.execPath,
              outputs: ['bot.js'],
              stateRootEnv: [],
              stopTimeoutMs: STOP_TIMEOUT_MS,
              logs: {
                out: 'logs/unselected-out',
                error: 'logs/unselected-error',
                combined: 'logs/unselected-combined',
              },
            },
          ]
        : []),
    ],
  });
  const file = (name: string) => path.join(stateRoot, name);
  const contextOf = (sha: string): ReleaseProcessContext => ({
    project,
    sha,
    releaseRoot: path.join(fixture.runtimeRoot, 'releases', sha),
    stateRoot,
    currentLink: path.join(fixture.runtimeRoot, 'current'),
  });
  for (const sha of releases) {
    const { releaseRoot } = contextOf(sha);
    await mkdir(releaseRoot, { recursive: true });
    await writeFile(path.join(releaseRoot, 'bot.js'), botSource(stateRoot));
  }
  /* Retain the predecessor's authenticated generation and output bytes, never the successor's. */
  const retain = async (sha: string, result: ProcessActivationResult) => {
    const { releaseRoot } = contextOf(sha);
    const snapshot = result.after.bot;
    const generation = snapshot?.runtimeGeneration;
    if (!snapshot || !generation)
      throw new Error('the activation recorded no generation');
    const binding: ReleaseProcessBinding = {
      sha,
      releaseRoot,
      runtimeGeneration: generation,
      releaseEnvironment: snapshot.releaseEnvironment,
      outputs: await hashOutputTrees(releaseRoot, generation.process.outputs, {
        runtimeStatePaths: generation.process.runtimeStatePaths,
      }),
    };
    await writeFile(
      path.join(releaseRoot, '.release.json'),
      JSON.stringify({
        sha,
        runtimeGenerations: { bot: generation },
        processActivation: { bindings: { bot: binding } },
      }),
    );
  };
  const activate = async (
    sha: string,
    before: Awaited<ReturnType<typeof supervisor.inspect>>,
    sameRelease = false,
  ) => {
    const context = contextOf(sha);
    const result = await supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease,
      previouslyVerified: false,
      selectedProcesses: ['bot'],
      targetBindingStrategy: 'disruptive',
      bindings: { bot: { sha, releaseRoot: context.releaseRoot, outputs: {} } },
      actions: { bot: 'reconcile' },
      before,
      async switchCurrent() {},
    });
    await retain(sha, result);
    return result;
  };
  const events = async (): Promise<SingletonEvent[]> =>
    (await readFile(file('journal.jsonl'), 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const ready = (sha: string) =>
    until(
      async () =>
        (await readFile(file(`ready-${sha}`), 'utf8').catch(() => null)) !== null,
      10_000,
      `the holder of release ${sha.slice(0, 1)} acquired the resource`,
    );
  return {
    sha: { a: releases[0] ?? '', b: releases[1] ?? '', c: releases[2] ?? '' },
    file,
    supervisor,
    contextOf,
    activate,
    events,
    ready,
    inspect: (sha: string) => supervisor.inspect(contextOf(sha)),
  };
}
