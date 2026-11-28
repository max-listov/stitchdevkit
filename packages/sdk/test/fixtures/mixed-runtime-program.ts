import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import {
  MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  RELEASE_IDENTITY_FILE_ENV,
  RELEASE_ROOT_ENV,
  RELEASE_SHA_ENV,
} from '../../release/src/contract/environment.ts';
import { createManagedApplicationRuntimePassport } from '../../release/src/managed-application/managed-application-runtime-preset.ts';
import { RELEASE_STATE_ROOT_ENV } from '../../src/application-state-root.ts';

/** A genuine application installation owns native packaging; the helper introduces no loader. */
export async function mixedRuntimeProgram(root: string, consumer: string) {
  const output = path.join(root, 'program');
  const runtime = path.join(root, 'runtime');
  const sha = 'a'.repeat(40);
  const releaseRoot = path.join(runtime, 'releases', sha);
  const identityFile = path.join(
    releaseRoot,
    MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  );
  const passport = createManagedApplicationRuntimePassport({
    identity: {
      schemaVersion: 1,
      projectId: 'mixed-program',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: sha,
    declaration: {
      schema: 'managed-application-runtime-declaration/v1',
      roles: [],
      applicationId: 'mixed-program',
      componentId: 'app',
      processName: 'mixed-program',
      packageRoot: '.',
      entrypoint: 'program.js',
      artifactPaths: ['program.js'],
      inputs: ['entry.ts'],
      runtime: { mode: 'pm2', targetId: 'app', processName: 'mixed-program' },
      scripts: {
        check: 'check',
        test: 'test',
        lifecycle: 'test:lifecycle',
        build: 'build',
      },
      readinessProbeId: 'health',
      stateExporter: 'stitchkit-application-snapshot/v1',
      shutdown: { gracePeriodMs: 100, forceTimeoutMs: 5_000 },
    },
  });
  // Use the same engine-owned identity location as the exported protocol.
  const environment = {
    [RELEASE_SHA_ENV]: sha,
    [RELEASE_ROOT_ENV]: releaseRoot,
    [RELEASE_STATE_ROOT_ENV]: path.join(runtime, 'state'),
    [RELEASE_IDENTITY_FILE_ENV]: identityFile,
  };
  await mkdir(path.dirname(identityFile), { recursive: true });
  await writeFile(identityFile, JSON.stringify(passport));
  const entry = path.join(consumer, 'mixed-entry.ts');
  await writeFile(
    entry,
    `
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createApplication} from 'stitchkit/application';
import {runNativeCommand} from 'stitchkit/process';
import {createManagedFileBoundary,writeFileAtomic} from 'stitchkit/files';
import {createApplicationStatePublisher} from 'stitchdevkit/runtime';
import {until} from ${JSON.stringify(path.resolve(import.meta.dir, '../../../../test/fixtures/until.ts'))};
const application=createApplication({id:'mixed-program'});
const errors=[];
const publisher=createApplicationStatePublisher({application,environment:${JSON.stringify(environment)},heartbeatIntervalMs:20,onPublisherError:({error})=>errors.push(error)});
await publisher.start();
await application.start();
const startedRevision=application.getSnapshot().revision;
await until(
  ()=>publisher.getStatus()?.lastDeliveredSnapshotRevision===startedRevision,
  5_000,
  'publication of the started application snapshot',
);
await application.shutdown();
const closed=await publisher.close();
assert.equal(closed.accepting,false);
assert.equal(closed.inFlight,false);
assert.equal(closed.pending,false);
assert.ok(closed.lastDeliveredPublication>1);
assert.equal(closed.lastDeliveredSnapshotRevision,application.getSnapshot().revision);
assert.deepEqual(errors,[]);
const boundary=await createManagedFileBoundary({root:process.cwd()});
await writeFileAtomic(process.cwd()+'/native-probe','native',{replace:true});
const bytes=await boundary.read('native-probe',{rejectSymlinks:true,singleLink:true,stable:true});
assert.equal(new TextDecoder().decode(bytes.bytes),'native');
const result=await runNativeCommand({executable:process.execPath,args:['-e','console.log("native process ok")'],cwd:process.cwd(),envPolicy:'ambient',capture:true,timeoutMs:5000,maxOutputBytes:65536});
assert.equal(result.exitCode,0);console.log(new TextDecoder().decode(result.stdout));console.log('mixed runtime snapshot and native calls verified');
`,
  );
  const boundary = path.join(consumer, 'scripts/release');
  const builder = path.join(
    boundary,
    'node_modules/stitchdevkit/release/src/runtime/artifact.js',
  );
  await writeFile(
    path.join(boundary, 'build-mixed.ts'),
    `
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {buildRuntimeProgram,verifyRuntimeProgram} from ${JSON.stringify(builder)};
import {darwinNativePackaging} from 'stitchdevkit/darwin-native-packaging';
const entry=${JSON.stringify(entry)};const root=${JSON.stringify(output)};
await buildRuntimeProgram({entrypoint:entry,root,entry:'program.js'});
const rows=await verifyRuntimeProgram({root,entry:'program.js'});assert.equal(rows.filter(row=>row.file.endsWith('.node')).length,2);
const foreign=darwinNativePackaging({entryPath:'wrong.js',directory:'native'});
let refusal;
try {
 const refused=await Bun.build({entrypoints:[entry],target:'bun',naming:{entry:'wrong.js'},plugins:[foreign.plugin]});
 assert.equal(refused.success,false);assert.equal(refused.outputs.length,0);refusal=refused.logs.map(log=>log.message).join(' | ');
} catch(error) { refusal=error instanceof AggregateError ? error.errors.map(item=>item?.message??String(item)).join(' | ') : String(error); }
assert.ok(refusal.includes('the entry imports another installation'),refusal);assert.equal(existsSync(root+'/wrong.js'),false);
console.log('entry-owned packaging and foreign-plugin refusal verified');
`,
  );
  await requireProcess(['bun', '--no-install', 'build-mixed.ts'], boundary);
  const hidden = `${consumer}.hidden`;
  await rename(consumer, hidden);
  try {
    await requireProcess(['bun', '--no-install', 'program.js'], output);
    if ((await readFile(path.join(output, 'native-probe'), 'utf8')) !== 'native')
      throw new Error('mixed native file control differs');
  } finally {
    await rename(hidden, consumer);
  }
  return output;
}
