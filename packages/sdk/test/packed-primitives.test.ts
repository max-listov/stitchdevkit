import { expect, test } from 'bun:test';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PREPARED_SDK_ENVIRONMENT } from '../../../test/fixtures/prepared-sdk.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import metadata from '../package.json';
import { withCompilerSlot } from '../src/compiler-admission.ts';
import { compilerThreadArguments } from '../src/compiler-threads.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { installedDependency } from '../src/installed-dependency.ts';
import { assertPackedPackageContract } from '../src/packed-package.ts';
import { packDevkitArtifact } from './fixtures/packed-devkit.ts';

const tempRoot = temporaryRoots();

/** Actual tgz, declared public dependencies, strict types and a browser-only graph. */
test('the packed package installs its public runtime and strict type dependencies without optional peers', async () => {
  const root = await tempRoot('sdk-neutral-consumer-');
  const artifact = await packDevkitArtifact(path.join(root, 'pack'));
  await assertPackedPackageContract({
    archivePath: artifact.archivePath,
    expectedName: 'stitchdevkit',
    expectedVersion: metadata.version,
  });
  const consumer = path.join(root, 'consumer');
  await mkdir(consumer);
  const zodMetadata = JSON.parse(
    await readFile(
      path.resolve(import.meta.dir, '../node_modules/zod/package.json'),
      'utf8',
    ),
  );
  await writeFile(
    path.join(consumer, 'package.json'),
    JSON.stringify({
      type: 'module',
      dependencies: {
        stitchdevkit: `file:${artifact.archivePath}`,
        zod: zodMetadata.version,
      },
    }),
  );
  async function run(argv: [string, ...string[]]) {
    try {
      const result = await runProcess(argv, consumer);
      if (result.exitCode !== 0)
        throw new Error(`exit ${result.exitCode}: ${result.stderr || result.stdout}`);
      return result.stdout;
    } catch (cause) {
      throw new Error(`Packed consumer command failed: ${argv.join(' ')}`, { cause });
    }
  }
  await run(['bun', 'install', '--ignore-scripts', '--prefer-offline']);
  // The package manager decides where an ordinary dependency lives; the SDK's own lookup finds it.
  const sdk = path.join(consumer, 'node_modules/stitchdevkit');
  const pins: Array<[string, string]> = [
    ['stitchkit', metadata.dependencies.stitchkit],
    ['ky', metadata.dependencies.ky],
  ];
  for (const [name, version] of pins)
    expect((await installedDependency(name, sdk))?.metadata.version).toBe(version);
  const library = path.join(sdk, 'lib');
  for (const optional of ['ai', '@modelcontextprotocol/server'])
    expect(
      await Bun.file(
        path.join(consumer, `node_modules/${optional}/package.json`),
      ).exists(),
    ).toBe(false);
  expect(await Bun.file(path.join(library, 'provenance.json')).exists()).toBe(false);
  expect(
    await readFile(
      path.join(consumer, 'node_modules/stitchdevkit/src/command.js'),
      'utf8',
    ),
  ).toContain('stitchkit/process');
  expect(
    await readFile(
      path.join(consumer, 'node_modules/stitchdevkit/types/src/durable-file.d.ts'),
      'utf8',
    ),
  ).toContain('stitchkit/files');
  /* The notices name what is bundled: the StitchKit installed here, a dev build of it included. */
  const bundled = await installedDependency(
    'stitchkit',
    path.resolve(import.meta.dir, '..'),
  );
  expect(await readFile(path.join(library, 'THIRD_PARTY_NOTICES.txt'), 'utf8')).toContain(
    `stitchkit@${bundled?.metadata.version}`,
  );
  expect(
    (await readdir(path.join(library, 'entrypoints'))).some((name) =>
      name.endsWith('.node'),
    ),
  ).toBe(true);
  const browserEntry = path.join(consumer, 'browser-entry.js');
  await Promise.all([
    writeFile(
      path.join(consumer, 'runtime.mjs'),
      `import assert from 'node:assert/strict'; import {createHash} from 'node:crypto'; import {readFile} from 'node:fs/promises'; import {ReleaseTransitionSchema} from 'stitchdevkit/release-transition'; import {canonicalJson,fileSha256} from 'stitchdevkit'; import {canonicalDigest} from 'stitchdevkit/canonical-json-web'; import {commandText,runFiniteCommand} from 'stitchdevkit'; assert.equal(ReleaseTransitionSchema.safeParse({schema:'release-transition/v4',invocationId:'fixture',command:'deploy',outcome:'no-op',impact:'nothing-changed',failedStage:null,summary:{status:'none'},serviceAvailability:{status:'not-measured',targetBindingStrategy:'disruptive',interruptionMs:null},product:{before:null,after:null},components:[],stages:[],at:'2026-10-02T10:00:00.000Z'}).success,true); assert.equal(ReleaseTransitionSchema.safeParse({schema:'release-transition/v5'}).success,false); assert.equal(canonicalJson({2:2,10:10}),'{"10":10,"2":2}'); assert.equal(await canonicalDigest({a:1}),'015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862'); assert.equal(await fileSha256('package.json'),createHash('sha256').update(await readFile('package.json')).digest('hex')); const r=await runFiniteCommand({argv:[process.execPath,'-e','console.log("captured")'],environment:'ambient',descendants:'terminate-after-leader',output:{capture:{maxBytes:4096}},timeoutMs:30000}); assert.equal(commandText(r,'stdout',{trim:true}),'captured'); console.log('packed runtime ok');`,
    ),
    writeFile(
      path.join(consumer, 'update-authority.mjs'),
      `
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { consumerUpdaterRuntimeDigest, signConsumerUpdateAuthority, verifyConsumerUpdateAuthority } from 'stitchdevkit';
const keys = generateKeyPairSync('ed25519');
const digest = await consumerUpdaterRuntimeDigest();
const root = process.cwd();
const packageRoot = await realpath(root+'/node_modules/stitchdevkit');
assert.equal(await consumerUpdaterRuntimeDigest(packageRoot),digest);
const authority = {
  publicKeyPem: String(keys.publicKey.export({type:'spki',format:'pem'})),
  receipt: signConsumerUpdateAuthority({schema:'consumer-update-authority/v2', consumerRoot:root,
    updaterDigest:digest, protocol:'owner-file/v1', issuedAt:new Date().toISOString(),
    expiresAt:new Date(Date.now()+120000).toISOString(), quiescenceEvidenceRef:'isolated-packed-fixture'},String(keys.privateKey.export({type:'pkcs8',format:'pem'}))),
};
const admitted = async (observedDigest) => verifyConsumerUpdateAuthority(authority,{consumerRoot:root,updaterDigest:observedDigest});
await admitted(digest);
let mutations=0;
const outputs = packageRoot+'/lib/entrypoints';
const native = (await readdir(outputs)).find(name=>name.endsWith('.node'));
assert.ok(native);
for (const filename of [outputs+'/'+native, outputs+'/update.js']) {
  const bytes=await readFile(filename);
  await writeFile(filename,Buffer.concat([bytes,Buffer.from('corrupt-runtime-control')]));
  try {
    const changedDigest=await consumerUpdaterRuntimeDigest();
    assert.notEqual(changedDigest,digest);
    await assert.rejects(admitted(changedDigest),/root or updater revision refused/);
  } finally { await writeFile(filename,bytes); }
  await rename(filename,filename+'.removed');
  try {
    if (filename.endsWith('update.js')) await assert.rejects(consumerUpdaterRuntimeDigest(),/updater entrypoint missing/);
    else {
      const removedDigest=await consumerUpdaterRuntimeDigest();
      assert.notEqual(removedDigest,digest);
      await assert.rejects(admitted(removedDigest),/root or updater revision refused/);
    }
  } finally { await rename(filename+'.removed',filename); }
}
const restoredDigest=await consumerUpdaterRuntimeDigest();
assert.equal(restoredDigest,digest);
assert.equal(mutations,0);
await admitted(restoredDigest);
console.log('packed update authority ok');
`,
    ),
    writeFile(
      path.join(consumer, 'quality-policy.mjs'),
      `import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {inspectPolicyConfiguration} from './node_modules/stitchdevkit/quality/src/policy-config.js';
const configPath=process.cwd()+'/quality-control-'+process.pid+'.json';
const declaration={biomeProfile:'strict',deferred:{},boundaries:{uiPrimitives:[],mcpAdapter:[],apiPathPrefix:null}};
for(const exclude of ['!src/*.ts','!src/**','!**/*.test.ts']){
 await writeFile(configPath,JSON.stringify({extends:['stitchdevkit/quality/biome'],plugins:[{path:'./no-type-assertions.grit',includes:['**',exclude]}]}));
 const actual=inspectPolicyConfiguration({configPath,declaration}).filter(finding=>finding.kind==='plugin-excludes-product');
 assert.deepEqual(actual,exclude==='!**/*.test.ts'?[]:[{kind:'plugin-excludes-product',plugin:'no-type-assertions.grit',pattern:exclude}]);
}
console.log('packed Quality product exclusion refused');`,
    ),
    writeFile(
      browserEntry,
      "export {canonicalDigest} from 'stitchdevkit/canonical-json-web';",
    ),
    writeFile(path.join(consumer, 'negative.mjs'), "import 'ai';"),
    writeFile(
      path.join(consumer, 'types.ts'),
      `import {runFiniteCommand,verifyConsumerUpdateAuthority,consumerUpdaterRuntimeDigest} from 'stitchdevkit'; void runFiniteCommand; void verifyConsumerUpdateAuthority; void consumerUpdaterRuntimeDigest; import {canonicalJson} from 'stitchdevkit'; const text: string=canonicalJson({a:1}); void text;`,
    ),
    writeFile(
      path.join(consumer, 'invalid.ts'),
      'const invalid: number = "invalid"; void invalid;\n',
    ),
    writeFile(
      path.join(consumer, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          target: 'ES2022',
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          types: ['node'],
        },
        include: ['types.ts', 'invalid.ts'],
      }),
    ),
  ]);

  const runUpdateAuthoritySerially = async () => {
    for (const runtime of ['bun', 'node'])
      expect(await run([runtime, 'update-authority.mjs'])).toContain(
        'packed update authority ok',
      );
  };

  const runBrowserProbe = async () => {
    await run(['bun', 'build', browserEntry, '--target=browser', '--outfile=browser.js']);
    const browserText = await readFile(path.join(consumer, 'browser.js'), 'utf8');
    for (const forbidden of ['node:', '.node', '@modelcontextprotocol/', 'from "ai"'])
      expect(browserText).not.toContain(forbidden);
  };

  const runTypecheckProbe = async () => {
    await mkdir(path.join(consumer, 'node_modules/@types'), { recursive: true });
    const cache = path.resolve(import.meta.dir, '../../../node_modules/.bun');
    const cacheEntries = await readdir(cache);
    const nodeTypes = cacheEntries.find((name) => name.startsWith('@types+node@'));
    const undici = cacheEntries.find((name) => name.startsWith('undici-types@'));
    if (!nodeTypes || !undici) throw new Error('Node type tools missing');
    await Promise.all([
      cp(
        path.join(cache, nodeTypes, 'node_modules/@types/node'),
        path.join(consumer, 'node_modules/@types/node'),
        { recursive: true, dereference: true },
      ),
      cp(
        path.join(cache, undici, 'node_modules/undici-types'),
        path.join(consumer, 'node_modules/undici-types'),
        { recursive: true, dereference: true },
      ),
    ]);
    const compiler = path.resolve(import.meta.dir, '../../../node_modules/.bin/tsc');
    // One run proves both halves: valid exports typecheck with zero diagnostics while the
    // strict negative control beside them still reports TS2322.
    const checked = await withCompilerSlot(() =>
      runProcess(
        [
          compiler,
          '-p',
          'tsconfig.json',
          '--pretty',
          'false',
          ...compilerThreadArguments(),
        ],
        consumer,
      ),
    );
    const diagnostics = checked.stdout
      .split('\n')
      .filter((line) => /: error TS\d+:/u.test(line));
    expect(checked.exitCode, `${checked.stdout}\n${checked.stderr}`).not.toBe(0);
    expect(diagnostics, `${checked.stdout}\n${checked.stderr}`).toHaveLength(1);
    expect(diagnostics[0]).toMatch(/^invalid\.ts\(\d+,\d+\): error TS2322:/u);
    expect(diagnostics.some((line) => line.startsWith('types.ts('))).toBe(false);
  };

  await Promise.all([
    ...['bun', 'node'].map(async (runtime) => {
      expect(await run([runtime, 'runtime.mjs'])).toContain('packed runtime ok');
    }),
    runUpdateAuthoritySerially(),
    ...['bun', 'node'].map(async (runtime) => {
      expect(await run([runtime, 'quality-policy.mjs'])).toContain(
        'packed Quality product exclusion refused',
      );
    }),
    runBrowserProbe(),
    ...['bun', 'node'].map(async (runtime) => {
      expect((await runProcess([runtime, 'negative.mjs'], consumer)).exitCode).not.toBe(
        0,
      );
    }),
    runTypecheckProbe(),
  ]);
}, 120_000);

test('two neutral packs of the same review tree carry identical bytes', async () => {
  const root = await tempRoot('sdk-pack-determinism-');
  // A gate run compares its prepared archive with a second pack of the same compiled library. That
  // two cold compilations agree is proved once in a gate, where the public release is assembled
  // twice (`test/public-publication-pipeline.test.ts`). Outside a gate both are compiled here.
  const prepared = Boolean(Bun.env[PREPARED_SDK_ENVIRONMENT]);
  const [first, second] = await Promise.all([
    packDevkitArtifact(path.join(root, 'first'), prepared ? 'prepared' : 'fresh'),
    packDevkitArtifact(path.join(root, 'second'), prepared ? 'repacked' : 'fresh'),
  ]);
  expect(await fileSha256(first.archivePath)).toBe(await fileSha256(second.archivePath));
}, 120_000);
