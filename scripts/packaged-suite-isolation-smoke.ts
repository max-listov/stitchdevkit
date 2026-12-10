import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConsumerDoctorResultSchema } from '../packages/sdk/src/doctor-schema.ts';
import { runInstalledCli, runInstalledEntrypoint } from './packaged-cli-smoke.ts';
import {
  type PackagedCommandResult,
  requirePackagedCommand,
} from './packaged-command.ts';
import { redactReleaseLog } from './release-log-redaction.ts';

function doctorDiagnostic(result: PackagedCommandResult): string {
  return [
    `stdout:\n${redactReleaseLog(result.stdout).slice(0, 4_096)}`,
    `stderr:\n${redactReleaseLog(result.stderr).slice(0, 4_096)}`,
  ].join('\n');
}

/** A command refusal is diagnosed before interpreting its output as the JSON contract. */
export async function readInstalledDoctor(root: string) {
  const result = await runInstalledCli(root, 'devkit', ['doctor', '.', '--json']);
  if (result.exitCode !== 0)
    throw new Error(
      `Packed suite doctor command failed (exit ${result.exitCode}):\n${doctorDiagnostic(result)}`,
    );
  let decoded: unknown;
  try {
    decoded = JSON.parse(result.stdout);
  } catch (cause) {
    throw new Error(
      `Packed suite doctor returned non-JSON (exit 0):\n${doctorDiagnostic(result)}`,
      { cause },
    );
  }
  const diagnosis = ConsumerDoctorResultSchema.safeParse(decoded);
  if (!diagnosis.success)
    throw new Error(
      `Packed suite doctor returned an invalid result schema:\n${doctorDiagnostic(result)}`,
      { cause: diagnosis.error },
    );
  return diagnosis.data;
}

/** Installed admission and argv behavior with an independent application dependency. */
export async function runPackagedSuiteIsolationSmoke(input: {
  consumerRoot: string;
  updaterRoot: string;
  updateArguments: string[];
  /** Restore initial `package.json`/`bun.lock` after the isolation check (default: true). */
  restore?: boolean;
}): Promise<void> {
  const root = input.consumerRoot;
  const shouldRestore = input.restore ?? true;
  const probe = path.join(root, 'terminal-record-check.ts');
  await Promise.all([
    requirePackagedCommand(['bun', 'run', 'verify'], root, 120_000),
    writeFile(
      probe,
      `
import { strict as assert } from 'node:assert';
const application=Bun.argv[2]==='application';
const toolRoot=${JSON.stringify(path.join(root, 'node_modules/stitchdevkit'))};
const {defineCliCommand}=await import(application?'stitchkit/cli':Bun.resolveSync('stitchkit/cli',toolRoot));
const {z}=await import(application?'zod':Bun.resolveSync('zod',toolRoot));
import { runTerminalCli } from ${JSON.stringify(path.join(root, 'node_modules/stitchdevkit/release/src/terminal/terminal-cli.js'))};
const input=z.strictObject({data:z.record(z.string(),z.unknown()),typed:z.strictObject({code:z.string(),count:z.number(),enabled:z.boolean()})});
for(const mode of [[],['--json'],['--dry-run']]) {
 let calls=0,code=0,output='';
 await runTerminalCli({name:'packed',version:'1.0.0',commands:[defineCliCommand({name:'read',description:'Read declared values.',input,output:input,handler:({input:value})=>{
 calls++;assert.deepEqual(value,{data:{code:'007',count:'5',enabled:'false'},typed:{code:'007',count:5,enabled:false}});return value;
 }})],argv:['read','--data.code=007','--data.count=5','--data.enabled=false','--typed.code=007','--typed.count=5','--typed.enabled=false',...mode],stdout:text=>{output+=text;},stderr:text=>{throw new Error(text);},exit:value=>{code=value;}});
 assert.equal(code,0);assert.equal(calls,mode[0]==='--dry-run'?0:1);
 if(mode[0]==='--dry-run')assert.ok(output.includes('code: 007'));
}
console.log('packed terminal lexical record controls verified');
`,
    ),
  ]);
  const [diagnosis] = await Promise.all([
    readInstalledDoctor(root),
    requirePackagedCommand(['bun', '--no-install', probe], root, 30_000),
  ]);
  if (!diagnosis.ready || diagnosis.state !== 'verified')
    throw new Error(
      `Packed suite doctor is not verified: ${redactReleaseLog(JSON.stringify(diagnosis))}`,
    );

  const packageFile = path.join(root, 'package.json');
  const lockFile = path.join(root, 'bun.lock');
  const initial = shouldRestore
    ? await Promise.all([readFile(packageFile), readFile(lockFile)])
    : null;
  await requirePackagedCommand(
    [
      'bun',
      'add',
      '--exact',
      '--ignore-scripts',
      '--prefer-offline',
      'stitchkit@0.108.1',
    ],
    root,
    300_000,
  );
  try {
    // An application dependency change invalidates its prior gate evidence as usual.
    await requirePackagedCommand(['bun', 'run', 'verify'], root, 120_000);
    const [isolation, update] = await Promise.all([
      readInstalledDoctor(root),
      runInstalledEntrypoint(input.updaterRoot, 'update', input.updateArguments),
      requirePackagedCommand(['bun', '--no-install', probe, 'application'], root, 30_000),
    ]);
    const sdk = isolation.checks.find((check) => check.id === 'sdk-dependencies');
    if (!isolation.ready || sdk?.status !== 'passed')
      throw new Error(
        `Application dependency change affected DevKit: ${redactReleaseLog(JSON.stringify(isolation))}`,
      );
    if (update.exitCode !== 0)
      throw new Error(
        `Different application StitchKit refused: ${update.stdout}\n${update.stderr}`,
      );
  } finally {
    if (initial !== null) {
      await writeFile(packageFile, initial[0]);
      await writeFile(lockFile, initial[1]);
      await requirePackagedCommand(
        ['bun', 'install', '--ignore-scripts', '--frozen-lockfile'],
        root,
        300_000,
      );
    }
  }
}
