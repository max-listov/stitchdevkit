import { beforeAll, expect, test } from 'bun:test';
import { chmod, copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gateInputDigest } from '../packages/sdk/src/accountability/digests.ts';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import { qualifiedSourceTree } from '../packages/sdk/test/fixtures/qualified-suite.ts';
import { verifyPreparedSdk } from '../scripts/verify-sdk.ts';
import { git } from './fixtures/git.ts';
import { prepareSdkFixture } from './fixtures/pack-sdk-artifact.ts';
import { PREPARED_SDK_ENVIRONMENT } from './fixtures/prepared-sdk.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const root = temporaryRoots();
const fileInputs = temporaryRoots({ lifetime: 'file' });
const author = path.resolve(import.meta.dir, '../packages/sdk');
const helper = path.resolve(import.meta.dir, 'fixtures/pack-sdk-artifact.ts');
let archive: string;
let manifest: string;
beforeAll(async () => {
  const descriptorFile =
    Bun.env.DEVKIT_TEST_PREPARED_SDK ??
    (await prepareSdkFixture(author, await fileInputs('sdk-prepared-input-')));
  const descriptor = JSON.parse(await readFile(descriptorFile, 'utf8'));
  archive = descriptor.archivePath;
  manifest = descriptor.manifestPath;
}, 120_000);

async function fixture(fullSource = false) {
  const owned = await root('prepared-sdk-control-');
  const source = fullSource
    ? await qualifiedSourceTree(owned)
    : path.join(owned, 'source');
  if (!fullSource) {
    const packageRoot = path.join(source, 'packages/sdk');
    await mkdir(path.join(packageRoot, 'src'), { recursive: true });
    await copyFile(
      path.join(author, 'package.json'),
      path.join(packageRoot, 'package.json'),
    );
    await copyFile(
      path.join(author, 'src/package-cli.ts'),
      path.join(packageRoot, 'src/package-cli.ts'),
    );
    await symlink(
      path.resolve(author, '../../node_modules'),
      path.join(source, 'node_modules'),
    );
    await writeFile(path.join(source, '.gitignore'), 'node_modules/\n');
    await git(source, 'init', '-b', 'main');
    await git(source, 'config', 'user.name', 'Prepared Input Fixture');
    await git(source, 'config', 'user.email', 'prepared-input@example.invalid');
    await git(source, 'add', '.');
    await git(source, 'commit', '-m', 'prepared input identity');
  }
  const inputs = path.join(owned, 'inputs');
  await mkdir(inputs);
  const archivePath = path.join(inputs, path.basename(archive));
  const manifestPath = `${archivePath}.manifest.json`;
  await copyFile(archive, archivePath);
  await copyFile(manifest, manifestPath);
  const descriptorFile = path.join(inputs, 'descriptor.json');
  await writeFile(
    descriptorFile,
    JSON.stringify({
      packageRoot: path.join(source, 'packages/sdk'),
      sourceDigest: await gateInputDigest({
        root: source,
        excludedPaths: [],
        excludedPatterns: [],
      }),
      archivePath,
      archiveDigest: await fileSha256(archivePath),
      manifestPath,
      manifestDigest: await fileSha256(manifestPath),
    }),
  );
  return { owned, source, archivePath, descriptorFile };
}

test('prepared archives are copied into independent mutable case scopes', async () => {
  const f = await fixture();
  const code = `
import assert from 'node:assert/strict';
import {stat,writeFile} from 'node:fs/promises';
import {fileSha256} from 'stitchdevkit';
import {packSdkArtifact} from ${JSON.stringify(helper)};
const first=await packSdkArtifact(process.cwd()+'/packages/sdk',process.argv[1]+'/first');
const second=await packSdkArtifact(process.cwd()+'/packages/sdk',process.argv[1]+'/second');
assert.equal(await fileSha256(first.archivePath),await fileSha256(second.archivePath));
assert.notEqual((await stat(first.archivePath)).ino,(await stat(second.archivePath)).ino);
await writeFile(first.archivePath,'case mutation');
assert.equal(await fileSha256(second.archivePath),await fileSha256(process.argv[2]));
console.log('independent case bytes');`;
  const result = await runProcess(['bun', '-e', code, f.owned, f.archivePath], f.source, {
    environmentWith: { DEVKIT_TEST_PREPARED_SDK: f.descriptorFile },
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('independent case bytes');
}, 60_000);

test('warm preparation rejects a changed archive or manifest before creating output', async () => {
  for (const changed of ['archive', 'manifest']) {
    const f = await fixture();
    const code = `
import assert from 'node:assert/strict';
import {chmod,readFile,writeFile} from 'node:fs/promises';
import {packSdkArtifact} from ${JSON.stringify(helper)};
await packSdkArtifact(process.cwd()+'/packages/sdk',process.argv[1]+'/first');
const d=JSON.parse(await readFile(process.env.DEVKIT_TEST_PREPARED_SDK,'utf8'));
const file=process.argv[2]==='archive'?d.archivePath:d.manifestPath;
// The prepared inputs are read-only; an editor that changes one makes it writable first.
await chmod(file,0o644);
await writeFile(file,Buffer.concat([await readFile(file),Buffer.from('changed input')]));
await assert.rejects(packSdkArtifact(process.cwd()+'/packages/sdk',process.argv[1]+'/refused'),/bytes changed/);
assert.equal(await Bun.file(process.argv[1]+'/refused/'+d.archivePath.split('/').at(-1)).exists(),false);
console.log('warm mutation refused');`;
    const result = await runProcess(['bun', '-e', code, f.owned, changed], f.source, {
      environmentWith: { DEVKIT_TEST_PREPARED_SDK: f.descriptorFile },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('warm mutation refused');
  }
}, 60_000);

test('the end of the run refuses an author tree that moved while the cases ran, and passes one that did not', async () => {
  const f = await fixture();
  const code = `
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {assertPreparedSdkCurrent} from ${JSON.stringify(helper)};
const descriptorFile=process.env.DEVKIT_TEST_PREPARED_SDK;
await assertPreparedSdkCurrent(descriptorFile);
const file=process.cwd()+'/packages/sdk/src/package-cli.ts';
await writeFile(file,Buffer.concat([await readFile(file),Buffer.from('changed input')]));
await assert.rejects(assertPreparedSdkCurrent(descriptorFile),/source changed/);
console.log('moved source refused');`;
  const result = await runProcess(['bun', '-e', code], f.source, {
    environmentWith: { DEVKIT_TEST_PREPARED_SDK: f.descriptorFile },
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('moved source refused');
}, 60_000);

test('the verify stage needs a run, passes an archive that describes the tree and refuses one that does not', async () => {
  await expect(verifyPreparedSdk({})).rejects.toThrow('verify-sdk-needs-a-run');
  const f = await fixture();
  expect(
    await verifyPreparedSdk({ [PREPARED_SDK_ENVIRONMENT]: f.descriptorFile }),
  ).toContain('still describes the tree');
  const descriptor = JSON.parse(await readFile(f.descriptorFile, 'utf8'));
  /* The prepared inputs are read-only; an editor that changes one makes it writable first. */
  await chmod(descriptor.archivePath, 0o644);
  await writeFile(
    descriptor.archivePath,
    Buffer.concat([await readFile(descriptor.archivePath), Buffer.from('changed input')]),
  );
  await expect(
    verifyPreparedSdk({ [PREPARED_SDK_ENVIRONMENT]: f.descriptorFile }),
  ).rejects.toThrow('bytes changed');
}, 60_000);

test('the end of the run cannot certify an archive of another version or tool pin', async () => {
  for (const changed of ['version', 'stitchkit']) {
    const f = await fixture();
    const code = `
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {gateInputDigest} from 'stitchdevkit';
import {assertPreparedSdkCurrent} from ${JSON.stringify(helper)};
const file=process.cwd()+'/packages/sdk/package.json';
const metadata=JSON.parse(await readFile(file,'utf8'));
if(process.argv[1]==='version')metadata.version='0.999.0';else metadata.dependencies.stitchkit='0.0.1';
await writeFile(file,JSON.stringify(metadata));
const descriptorFile=process.env.DEVKIT_TEST_PREPARED_SDK;
const d=JSON.parse(await readFile(descriptorFile,'utf8'));
d.sourceDigest=await gateInputDigest({root:process.cwd(),excludedPaths:[],excludedPatterns:[]});
await writeFile(descriptorFile,JSON.stringify(d));
await assert.rejects(assertPreparedSdkCurrent(descriptorFile),process.argv[1]==='version'?/identity differs/:/qualified dependency pins/);
console.log('qualification changed refused');`;
    const result = await runProcess(['bun', '-e', code, changed], f.source, {
      environmentWith: { DEVKIT_TEST_PREPARED_SDK: f.descriptorFile },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('qualification changed refused');
  }
}, 60_000);

test('retargeted checkout aliases with identical source bytes require a new physical pack', async () => {
  const f = await fixture(true);
  const other = await qualifiedSourceTree(await root('prepared-sdk-other-checkout-'));
  const code = `
import assert from 'node:assert/strict';
import {readFile,writeFile,rm,symlink} from 'node:fs/promises';
import {assertPackedPackageContract,gateInputDigest} from 'stitchdevkit';
import {packSdkArtifact} from ${JSON.stringify(helper)};
import {git} from ${JSON.stringify(path.resolve(import.meta.dir, 'fixtures/git.ts'))};
const d=JSON.parse(await readFile(process.env.DEVKIT_TEST_PREPARED_SDK,'utf8'));
const original=JSON.parse(await readFile(d.manifestPath,'utf8'));
const metadata=JSON.parse(await readFile(process.cwd()+'/packages/sdk/package.json','utf8'));
await assertPackedPackageContract({archivePath:d.archivePath,expectedName:metadata.name,expectedVersion:metadata.version,expectedStitchkitVersion:metadata.dependencies.stitchkit});
const alias=process.argv[1]+'/checkout-alias';
await symlink(process.cwd(),alias);
d.packageRoot=alias+'/packages/sdk';
assert.equal(d.sourceDigest,await gateInputDigest({root:process.argv[2],excludedPaths:[],excludedPatterns:[]}));
await writeFile(process.env.DEVKIT_TEST_PREPARED_SDK,JSON.stringify(d));
await rm(alias);
await symlink(process.argv[2],alias);
const packed=await packSdkArtifact(alias+'/packages/sdk',process.argv[1]+'/retargeted');
const actual=JSON.parse(await readFile(packed.manifestPath,'utf8'));
const sourceSha=await git(process.argv[2],'rev-parse','HEAD');
assert.notEqual(original.baseSourceSha,sourceSha);
assert.equal(actual.baseSourceSha,sourceSha);
console.log('physical retarget packed independently');`;
  const result = await runProcess(['bun', '-e', code, f.owned, other], f.source, {
    environmentWith: { DEVKIT_TEST_PREPARED_SDK: f.descriptorFile },
    timeoutMs: 120_000,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('physical retarget packed independently');
}, 120_000);
