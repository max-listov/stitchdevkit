import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor, Pm2StopFailure } from '../../src/adapters/index.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../../src/process/process-activation.ts';
import { createReleaseFixture } from '../project-fixture.ts';

async function content(file: string) {
  return readFile(file, 'utf8').catch(() => null);
}

async function scenario(stalled: boolean) {
  const fixture = await createReleaseFixture();
  const releaseRoot = path.join(fixture.runtimeRoot, 'releases', fixture.sha);
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  await mkdir(releaseRoot, { recursive: true });
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  const file = (name: string) => path.join(stateRoot, name);
  await writeFile(
    path.join(releaseRoot, 'backend.js'),
    `
const fs = require('node:fs');
const server = Bun.serve({ hostname:'127.0.0.1', port:fs.existsSync(${JSON.stringify(file('backend-port'))}) ? Number(fs.readFileSync(${JSON.stringify(file('backend-port'))}, 'utf8')) : 0, fetch(req) {
 if (new URL(req.url).pathname === '/event') fs.writeFileSync(${JSON.stringify(file('delivered'))}, String(Date.now()));
 return new Response('ok');
}});
fs.writeFileSync(${JSON.stringify(file('backend-port'))}, String(server.port));
process.on('SIGINT', () => { fs.writeFileSync(${JSON.stringify(file('backend-stopped'))}, String(Date.now())); server.stop(true); process.exit(0); });
`,
  );
  await writeFile(
    path.join(releaseRoot, 'web.js'),
    `
const fs = require('node:fs');
const server = Bun.serve({ hostname:'127.0.0.1', port:fs.existsSync(${JSON.stringify(file('web-port'))}) ? Number(fs.readFileSync(${JSON.stringify(file('web-port'))}, 'utf8')) : 0, fetch(){ return new Response('ok'); }});
fs.writeFileSync(${JSON.stringify(file('web-port'))}, String(server.port));
process.on('SIGINT', () => { server.stop(true); process.exit(0); });
`,
  );
  await writeFile(
    path.join(releaseRoot, 'worker.js'),
    `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(file('worker-ready'))}, 'ready');
process.on('SIGINT', async () => {
 ${
   stalled
     ? 'return;'
     : `await Bun.sleep(500);
 fs.writeFileSync(${JSON.stringify(file('durable'))}, 'job-complete');
 const port = fs.readFileSync(${JSON.stringify(file('backend-port'))}, 'utf8');
 const response = await fetch('http://127.0.0.1:'+port+'/event');
 process.exit(response.ok ? 0 : 1);`
 }
});
setInterval(() => {}, 1000);
`,
  );
  await writeFile(path.join(releaseRoot, 'tma.js'), 'setInterval(() => {}, 1000);');
  const supervisor = createPm2Supervisor();
  const names = ['backend', 'web', 'worker', 'tma'];
  const project = defineReleaseProject({
    ...fixture.project,
    processSupervisor: supervisor,
    processes: names.map((name) => ({
      name,
      cwd: '.',
      executable: `${name}.js`,
      interpreter: process.execPath,
      outputs: [`${name}.js`],
      stateRootEnv: [],
      ...(name === 'worker' ? { dependsOn: ['backend'] } : {}),
      stopTimeoutMs: 2000,
      logs: {
        out: `logs/${name}-out`,
        error: `logs/${name}-error`,
        combined: `logs/${name}-combined`,
      },
    })),
  });
  const context: ReleaseProcessContext = {
    project,
    sha: fixture.sha,
    releaseRoot,
    stateRoot,
    currentLink: path.join(fixture.runtimeRoot, 'current'),
  };
  const bindings = Object.fromEntries(
    names.map((name) => [name, { sha: fixture.sha, releaseRoot, outputs: {} }]),
  );
  await supervisor.activate(context, {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    selectedProcesses: names,
    targetBindingStrategy: 'disruptive',
    bindings,
    actions: {
      backend: 'reconcile',
      web: 'reconcile',
      worker: 'reconcile',
      tma: 'reconcile',
    },
    before: {},
    async switchCurrent() {},
  });
  await until(
    async () =>
      (await content(file('backend-port'))) !== null &&
      (await content(file('web-port'))) !== null &&
      (await content(file('worker-ready'))) !== null,
    /* A bound for the fact, not a clock: a loaded gate node started this stand in more than 5 s. */
    30_000,
    'stand did not become ready',
  );
  const before = await supervisor.inspect(context);
  const backendOrigin = `http://127.0.0.1:${await content(file('backend-port'))}`;
  const webOrigin = `http://127.0.0.1:${await content(file('web-port'))}`;
  const samples: Array<{ at: number; backend: boolean; web: boolean }> = [];
  let sampling = true;
  const sample = async () => {
    while (sampling) {
      const [backend, web] = await Promise.all(
        [backendOrigin, webOrigin].map(async (url) => {
          try {
            return (await fetch(url, { signal: AbortSignal.timeout(100) })).ok;
          } catch {
            return false;
          }
        }),
      );
      samples.push({ at: Date.now(), backend: backend === true, web: web === true });
      // sleeps: the external HTTP sampler measures availability at 20 ms intervals.
      await Bun.sleep(20);
    }
  };
  const sampler = sample();
  let result: ProcessActivationResult | undefined;
  let failure: unknown;
  try {
    result = await supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: true,
      previouslyVerified: false,
      selectedProcesses: ['backend', 'web', 'worker'],
      targetBindingStrategy: 'disruptive',
      bindings,
      actions: {
        backend: 'reconcile',
        web: 'reconcile',
        worker: 'reconcile',
        tma: 'skip',
      },
      before,
      async switchCurrent() {},
    });
  } catch (error) {
    failure = error;
  } finally {
    if (!failure) {
      await until(
        async () => {
          try {
            return (await fetch(backendOrigin)).ok && (await fetch(webOrigin)).ok;
          } catch {
            return false;
          }
        },
        30_000,
        'new generation did not restore HTTP listeners',
      );
      // sleeps: observe five further sampler intervals after HTTP recovery.
      await Bun.sleep(100);
    }
    sampling = false;
    await sampler;
  }
  if (stalled) {
    expect(failure).toBeInstanceOf(ProcessActivationFailure);
    if (!(failure instanceof ProcessActivationFailure)) throw failure;
    expect(failure.cause).toBeInstanceOf(Pm2StopFailure);
    if (!(failure.cause instanceof Pm2StopFailure)) throw failure.cause;
    expect(failure.cause.code).toBe('unclean-exit');
    expect(
      failure.result.operations?.find((one) => one.id === 'delete')?.durationMs,
    ).toBeGreaterThan(0);
    expect(failure.cause.processName).toBe('worker');
    expect(failure.cause.evidence.signal).toBe('SIGKILL');
    expect(await content(file('backend-stopped'))).toBeNull();
    expect(samples.every((one) => one.backend)).toBe(true);
    const after = await supervisor.inspect(context);
    expect(after.backend?.pid).toBe(before.backend?.pid);
    expect(after.tma?.pid).toBe(before.tma?.pid);
  } else {
    if (failure) throw failure;
    if (!result) throw new Error('missing activation result');
    expect(await content(file('durable'))).toBe('job-complete');
    const delivered = Number(await content(file('delivered')));
    const backendStopped = Number(await content(file('backend-stopped')));
    expect(delivered).toBeGreaterThan(0);
    expect(backendStopped).toBeGreaterThanOrEqual(delivered);
    expect(samples.filter((one) => one.at < delivered).every((one) => one.backend)).toBe(
      true,
    );
    expect(result.after.tma?.pid).toBe(before.tma?.pid);
    expect(result.after.tma?.restartCount).toBe(before.tma?.restartCount);
    const stops = result.operations?.find((one) => one.id === 'delete')?.stops;
    expect(stops?.find((one) => one.name === 'worker')?.status).toBe('clean');
    expect(stops?.find((one) => one.name === 'backend')?.wave).toBe(1);
    expect(stops?.some((one) => one.name === 'tma')).toBe(false);
  }
  const measured = (key: 'backend' | 'web') => {
    const failures = samples.filter((one) => !one[key]);
    return {
      samples: samples.length,
      failed: failures.length,
      observedFailureSpanMs:
        failures.length > 0 ? (failures.at(-1)?.at ?? 0) - (failures[0]?.at ?? 0) : 0,
      intervalMs: 20,
    };
  };
  console.log(
    JSON.stringify({ stalled, backend: measured('backend'), web: measured('web') }),
  );
  await runStageCommand({
    command: 'pm2',
    args: ['delete', 'all'],
    cwd: releaseRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: 10000,
    output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
  });
}

test('real PM2 dependency drain and failed worker barrier', async () => {
  await runStageCommand({
    command: 'pm2',
    args: ['ping'],
    cwd: '/',
    descendants: 'terminate-after-leader',
    timeoutMs: 10000,
    output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
  });
  await scenario(false);
  await scenario(true);
  console.log('NATIVE_PM2_DEPENDENCY_STOP_VERIFIED');
}, 150_000);
