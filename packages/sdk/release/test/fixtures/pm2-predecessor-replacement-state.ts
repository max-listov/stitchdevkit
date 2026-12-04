import { expect } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { runStageCommand, STAGE_QUERY_TIMEOUT_MS } from '../../src/engine/command.ts';
import { ReleaseMetadataSchema } from '../../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../../src/engine/metadata.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../../src/engine/options-schema.ts';
import { resolveReusedOutputBindings } from '../../src/engine/reused-output.ts';
import { activateRelease } from '../../src/engine/stages/activate.ts';
import { verifyRelease } from '../../src/engine/stages/verify.ts';
import {
  ComponentReleasePlanSchema,
  capturePm2PredecessorReplacement,
  createRuntimeGeneration,
  defineReleaseProject,
} from '../../src/index.ts';
import type { ReleaseActivationAttempt } from '../../src/managed-application/application-activation-attempt.ts';
import {
  type ProcessActivationEvidence,
  ProcessActivationFailure,
} from '../../src/process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../../src/process/process-binding.ts';
import type { Pm2PredecessorReplacementRequest } from '../../src/supervisor/pm2-predecessor-replacement-contract.ts';
import { createReleaseFixture, prepareDeclaredReleaseRoot } from '../project-fixture.ts';
import { publishReadinessSource, survivingChildSource } from './pm2-fixture-readiness.ts';

export const names = ['backend', 'retained', 'web', 'worker'];
export const selected = ['backend', 'web', 'worker'];
const ReadySchema = z.strictObject({ pid: z.number().int().positive(), sha: z.string() });
export const manager = Bun.env.PM2_HOME;
if (
  !manager ||
  !path.isAbsolute(manager) ||
  !path.basename(manager).startsWith('pm2-predecessor-replacement-')
)
  throw new Error('This fixture requires its own pm2-predecessor-replacement-* PM2_HOME');

export function attempt(sha: string): ReleaseActivationAttempt {
  return {
    invocationId: null,
    attemptId: randomUUID(),
    activationId: randomUUID(),
    sha,
    purpose: 'activation',
  };
}

export async function pm2(args: string[], cwd: string) {
  return runStageCommand({
    command: 'pm2',
    args,
    cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
  });
}

function application(
  stateRoot: string,
  name: string,
  old: boolean,
  shutdownError: boolean,
) {
  const file = (suffix: string) =>
    JSON.stringify(path.join(stateRoot, `${name}-${suffix}`));
  const childExecutable = Bun.which('node');
  if (!childExecutable) throw new Error('PM2 native qualifier requires its Node runtime');
  const childSource = survivingChildSource(stateRoot);
  return `const fs = require('node:fs');
${publishReadinessSource}
const starts = ${file('starts')};
fs.writeFileSync(starts,String(fs.existsSync(starts)?Number(fs.readFileSync(starts,'utf8'))+1:1));
const controlFile = ${JSON.stringify(path.join(stateRoot, 'controls.json'))};
const controls = () => fs.existsSync(controlFile)?JSON.parse(fs.readFileSync(controlFile,'utf8')):{};
${
  name === 'backend'
    ? `async function spawnChild(orphan){
 const errorFile=${JSON.stringify(path.join(stateRoot, 'child-error'))};
 const script=${JSON.stringify(path.join(stateRoot, 'child-runtime.js'))};
 fs.writeFileSync(script,${JSON.stringify(childSource)});
 if(orphan){
  const shell=Bun.which('sh');if(!shell)throw new Error('Native fixture shell unavailable');
  const child=Bun.spawn([shell,'-c','"$1" "$2" &','--',${JSON.stringify(childExecutable)},script],{env:{PATH:process.env.PATH},stdin:'ignore',stdout:'ignore',stderr:Bun.file(errorFile)});
  if(await child.exited!==0)throw new Error('Native orphan launcher failed');
 }else{
  Bun.spawn([${JSON.stringify(childExecutable)},script],{env:{PATH:process.env.PATH},detached:true,stdin:'ignore',stdout:'ignore',stderr:Bun.file(errorFile)});
 }
 const deadline=Date.now()+60000;
 while(!fs.existsSync(${JSON.stringify(path.join(stateRoot, 'child.json'))})){
  if(Date.now()>deadline)throw new Error('Native child readiness timed out');await Bun.sleep(10);
 }
}
const portFile = ${file('port')};
const server = Bun.serve({hostname:'127.0.0.1',port:fs.existsSync(portFile)?Number(fs.readFileSync(portFile,'utf8')):0,
fetch:async(request)=>{
 if(new URL(request.url).pathname==='/spawn-child'){
  await spawnChild(true);
 }
 return new Response(process.env.DEVKIT_RELEASE_SHA,{status:new URL(request.url).pathname==='/protected'&&request.headers.get('authorization')!=='Bearer fixture'?401:200});
}});
fs.writeFileSync(portFile,String(server.port));`
    : 'setInterval(()=>{},1000);'
}
process.on('SIGINT',async()=>{
 ${name === 'backend' ? 'server.stop(true);' : ''}
 ${shutdownError && name === 'backend' && old ? "console.error('ReferenceError: known predecessor shutdown defect');" : ''}
 const control = controls();
 ${name === 'backend' ? "if(control.stop==='late-child')await spawnChild(false);" : ''}
 if(${name === 'backend'}&&control.stop==='killed'){process.kill(process.pid,'SIGKILL');return;}
 process.exit(${name === 'backend'}&&control.stop==='exit7'?7:${name === 'backend' && old ? 1 : 0});
});
${name === 'backend' ? `if(controls().successorError&&${!old}) console.error('ReferenceError: successor runtime control');` : ''}
publishReadiness(${file('ready')},{pid:process.pid,sha:process.env.DEVKIT_RELEASE_SHA});
`;
}

function probe(stateRoot: string) {
  return `const fs=require('node:fs');
const controls=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(stateRoot, 'controls.json'))},'utf8'));
const phase=process.argv[process.argv.indexOf('--phase')+1];
const name=process.argv[process.argv.indexOf('--process')+1];
fs.appendFileSync(${JSON.stringify(path.join(stateRoot, 'probe-calls.jsonl'))},JSON.stringify({phase,name,cwd:process.cwd()})+'\\n');
if(controls.occupyAfterStop&&phase==='after-stop'){
  fs.writeFileSync(${JSON.stringify(path.join(stateRoot, 'after-stop-reached'))},String(Date.now()));
  const pause=new Int32Array(new SharedArrayBuffer(4));
  const waitMs=controls.occupyAfterStop.waitMs;
  if(!Number.isInteger(waitMs)||waitMs<=0){console.error('after-stop probe: occupyAfterStop.waitMs is not a positive whole number of ms: '+JSON.stringify(waitMs));process.exit(4);}
  const deadline=Date.now()+waitMs;
  while(!fs.existsSync(${JSON.stringify(path.join(stateRoot, 'after-stop-occupied'))})){
    if(Date.now()>deadline){
      fs.writeFileSync(${JSON.stringify(path.join(stateRoot, 'after-stop-gave-up'))},String(Date.now()));
      console.error('after-stop probe: the released port was not occupied within '+waitMs+' ms');
      process.exit(3);
    }
    Atomics.wait(pause,0,0,10);
  }
}
console.log(JSON.stringify({status:controls.blocked===phase?'active':'clear'}));
`;
}

/**
 * `probeTimeoutMs` is the replacement probe's deadline in the engine. A control that keeps the probe
 * waiting for something the test does names a deadline above that wait, so a loaded node turns into
 * a slower run of the same control rather than a probe the engine cut short.
 */
export async function replacementFixture(
  input: { shutdownError?: boolean; probeTimeoutMs?: number } = {},
) {
  const f = await createReleaseFixture();
  const stateRoot = path.join(f.runtimeRoot, 'state');
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
  const controlsFile = path.join(stateRoot, 'controls.json');
  await writeFile(controlsFile, '{}');
  const supervisor = createPm2Supervisor({
    predecessorReplacementProbe: {
      id: 'durable-work-v1',
      command: { executable: process.execPath, args: ['probe.js'] },
      timeoutMs: input.probeTimeoutMs ?? 15_000,
    },
  });
  const origin = async () =>
    `http://127.0.0.1:${await readFile(path.join(stateRoot, 'backend-port'), 'utf8')}`;
  const project = defineReleaseProject({
    ...f.project,
    processSupervisor: supervisor,
    deployment: { deploymentId: 'predecessor-replacement', environment: 'test' },
    processes: names.map((name) => ({
      name,
      cwd: '.',
      executable: `${name}.js`,
      outputs: [`${name}.js`],
      interpreter: process.execPath,
      stateRootEnv: [],
      stopTimeoutMs: 15_000,
      ...(name === 'web'
        ? { dependsOn: ['backend'] }
        : name === 'worker'
          ? { dependsOn: ['web'] }
          : {}),
      logs: {
        out: `logs/${name}-out`,
        error: `logs/${name}-error`,
        combined: `logs/${name}-combined`,
      },
    })),
    probes: [
      {
        id: 'backend-ready',
        phase: 'post-activation',
        process: 'backend',
        async verify(context) {
          await until(
            async () => {
              const response = await fetch(await origin(), {
                signal: AbortSignal.timeout(5000),
              });
              return (
                response.status === 200 &&
                (await response.text()) === context.processBindings.backend?.sha
              );
            },
            30_000,
            'Backend readiness did not match its immutable binding',
          );
          return undefined;
        },
      },
      {
        id: 'protected',
        phase: 'public',
        process: 'backend',
        dependsOn: ['backend-ready'],
        async verify(context) {
          const response = await fetch(`${await origin()}/protected`, {
            headers: { authorization: 'Bearer fixture' },
            signal: AbortSignal.timeout(5000),
          });
          expect(response.status).toBe(200);
          const binding = context.processBindings.backend;
          if (!binding) throw new Error('Protected probe backend binding missing');
          expect(await response.text()).toBe(binding.sha);
          return undefined;
        },
      },
    ],
  });
  const baseOptions = {
    ...f.options,
    project,
    command: 'deploy',
    processMode: 'supervisor',
    plan: undefined,
  };
  const context = (
    sha: string,
    activation?: ReleaseActivationAttempt,
  ): ReleaseProcessContext => ({
    project,
    sha,
    activation,
    releaseRoot: path.join(f.runtimeRoot, 'releases', sha),
    stateRoot,
    currentLink: path.join(f.runtimeRoot, 'current'),
  });
  const old = context(f.sha);
  const fixed = context('b'.repeat(40));
  const next = context('c'.repeat(40));
  const options = (
    target: ReleaseProcessContext,
    replacements?: Pm2PredecessorReplacementRequest[],
  ) =>
    ReleaseOptionsSchema.parse({
      ...baseOptions,
      sha: target.sha,
      predecessorReplacements: replacements,
      plan: ComponentReleasePlanSchema.parse({
        schemaVersion: 5,
        kind: target.sha === old.sha ? 'full' : 'selective',
        reason: 'native engine predecessor transition',
        changedPaths: ['backend.js'],
        adoptionPaths: [],
        controlPlanePaths: [],
        components: ['fixture'],
        gates: [],
        builds: [],
        outputs: (target.sha === old.sha ? names : selected).map((name) => `${name}.js`),
        reusedOutputs: target.sha === old.sha ? [] : ['retained.js'],
        processes: target.sha === old.sha ? names : selected,
        processOutputs: Object.fromEntries(names.map((name) => [name, [`${name}.js`]])),
        probes: ['backend-ready', 'protected'],
        databaseImpact: false,
      }),
    });
  for (const target of [old, fixed, next]) {
    await prepareDeclaredReleaseRoot(target.releaseRoot);
    for (const name of names)
      await writeFile(
        path.join(target.releaseRoot, `${name}.js`),
        application(
          stateRoot,
          name,
          target.sha === old.sha,
          input.shutdownError ?? false,
        ),
      );
    await writeFile(path.join(target.releaseRoot, 'probe.js'), probe(stateRoot));
    const metadata = ReleaseMetadataSchema.parse({
      sha: target.sha,
      subject: 'native predecessor replacement qualifier',
      runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
      runtimeGenerations: Object.fromEntries(
        names.map((name) => [name, createRuntimeGeneration(target, name)]),
      ),
      preparedAt: new Date().toISOString(),
      previousSha:
        target.sha === old.sha ? null : target.sha === fixed.sha ? old.sha : fixed.sha,
      activatedAt: null,
      processActivation: null,
      logOffsets: null,
      preflightProbes: {},
      gateEvidence: { mode: 'executed', reason: 'native test metadata', gates: [] },
    });
    await writeReleaseMetadata(createReleaseLayout(options(target)), metadata);
  }
  await pm2(['ping'], old.releaseRoot);
  const initial = await activateRelease(options(old), {});
  await ready(old, initial.after);
  for (const target of [fixed, next]) {
    const layout = createReleaseLayout(options(target));
    await writeReleaseMetadata(layout, {
      ...(await readReleaseMetadata(layout)),
      reusedOutputBindings: resolveReusedOutputBindings({
        reusedOutputs: ['retained.js'],
        processBindings: initial.bindings,
        selectedProcesses: selected,
        releasesRoot: path.join(f.runtimeRoot, 'releases'),
      }),
    });
  }
  const capture = async (target = fixed) => {
    const live = (await supervisor.inspect(target)).backend;
    if (!live?.runtimeGeneration)
      throw new Error('Native predecessor generation missing');
    return capturePm2PredecessorReplacement(target, {
      processName: 'backend',
      sha: live.releaseSha,
      generationDigest: live.runtimeGeneration.digest,
      reason: 'exact known shutdown exit 1',
    });
  };
  const controls = (value: Record<string, unknown>) =>
    writeFile(controlsFile, JSON.stringify(value));
  const metadata = (target = fixed) =>
    readReleaseMetadata(createReleaseLayout(options(target)));
  return {
    ...f,
    project,
    supervisor,
    stateRoot,
    old,
    fixed,
    next,
    options,
    controls,
    capture,
    initial,
    metadata,
    origin,
  };
}
export type ReplacementFixture = Awaited<ReturnType<typeof replacementFixture>>;

export const activeRoot = (context: ReleaseProcessContext) =>
  realpath(context.currentLink);

export async function ready(
  context: ReleaseProcessContext,
  snapshots: Record<string, ReleaseProcessSnapshot>,
) {
  await until(
    async () => {
      for (const [name, row] of Object.entries(snapshots)) {
        const file = Bun.file(path.join(context.stateRoot, `${name}-ready`));
        if (!(await file.exists())) return false;
        const observed = ReadySchema.parse(await file.json());
        if (observed.pid !== row.pid || observed.sha !== row.releaseSha) return false;
      }
      return true;
    },
    60_000,
    'Native PM2 processes did not report their expected instance and SHA',
  );
}

export async function frozen(context: ReleaseProcessContext) {
  return Object.fromEntries(
    await Promise.all(
      [...names.map((name) => `${name}.js`), '.release.json'].map(async (name) => [
        name,
        createHash('sha256')
          .update(await readFile(path.join(context.releaseRoot, name)))
          .digest('hex'),
      ]),
    ),
  );
}

export function stops(evidence: ProcessActivationEvidence) {
  return evidence.operations.flatMap((operation) => operation.stops ?? []);
}

export async function failedActivation(
  options: ReleaseOptions,
  activation = attempt(options.sha),
) {
  let failure: InstanceType<typeof ProcessActivationFailure> | undefined;
  try {
    await activateRelease(options, {}, { activation });
  } catch (error) {
    if (!(error instanceof ProcessActivationFailure)) throw error;
    failure = error;
  }
  if (!failure) throw new Error('Native refusal control admitted activation');
  return { failure, activation };
}

export const verify = (options: ReleaseOptions) =>
  verifyRelease(
    { ...options, command: 'verify', predecessorReplacements: undefined },
    {},
  );
