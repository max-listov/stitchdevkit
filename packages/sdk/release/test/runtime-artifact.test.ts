import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectNativeArtifact } from 'stitchkit/files/packaging';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { buildReleaseArtifact, releaseArtifactFiles } from '../src/artifact/bundle.ts';
import { writeArtifactChecksums } from '../src/artifact/checksums.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import {
  buildRuntimeProgram,
  RUNTIME_OUTPUTS,
  readRuntimeOutputs,
  retainRuntimeProgram,
  runtimeArtifactFiles,
  verifyRuntimeProgram,
} from '../src/runtime/artifact.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
async function scratch(prefix = 'runtime-output-') {
  const root = await tempRoot(prefix);
  return root;
}
async function run(
  args: readonly [string, ...string[]],
  cwd: string,
  environmentWith?: Record<string, string>,
) {
  const { exitCode, stdout, stderr } = await runProcess(args, cwd, {
    exact: true,
    ...(environmentWith ? { environmentWith } : {}),
  });
  return { exitCode, stdout, stderr };
}

test('the public builder retains the native output graph and a renamed observer runs after its source disappears', async () => {
  const root = await scratch();
  const entrypoint = path.join(root, 'entry.ts');
  await writeFile(
    entrypoint,
    `import {runNativeCommand} from ${JSON.stringify(fileURLToPath(import.meta.resolve('stitchkit/process')))}; import {createManagedFileBoundary,writeFileAtomic} from ${JSON.stringify(fileURLToPath(import.meta.resolve('stitchkit/files')))}; const boundary=await createManagedFileBoundary({root:process.cwd()}); await writeFileAtomic(process.cwd()+'/native-probe','native',{replace:true}); const bytes=await boundary.read('native-probe',{rejectSymlinks:true,singleLink:true,stable:true}); if(new TextDecoder().decode(bytes.bytes)!=='native')throw Error('native file read failed'); const result=await runNativeCommand({executable:process.execPath,args:['-e','console.log("native process ok")'],cwd:process.cwd(),envPolicy:'ambient',capture:true,timeoutMs:5000,maxOutputBytes:65536}); console.log(new TextDecoder().decode(result.stdout));`,
  );
  const artifact = path.join(root, 'artifact');
  await buildRuntimeProgram({ entrypoint, root: artifact, entry: 'program.js' });
  const rows = await verifyRuntimeProgram({ root: artifact, entry: 'program.js' });
  expect(rows.filter((row) => row.file.endsWith('.node'))).toHaveLength(2);
  expect(rows.some((row) => row.file.startsWith('runtime-assets/darwin-arm64'))).toBe(
    true,
  );
  await buildRuntimeProgram({ entrypoint, root: artifact, entry: 'second.js' });
  expect(
    (await verifyRuntimeProgram({ root: artifact, entry: 'second.js' })).filter((row) =>
      row.file.endsWith('.node'),
    ),
  ).toHaveLength(2);
  const sharedNative = rows.find((row) => row.file.endsWith('.node'));
  if (!sharedNative) throw new Error('Shared native output missing');
  const sharedPath = path.join(artifact, sharedNative.file);
  const sharedBytes = await readFile(sharedPath);
  const inventory = await readFile(path.join(artifact, RUNTIME_OUTPUTS));
  await writeFile(sharedPath, 'conflicting native bytes');
  await expect(
    buildRuntimeProgram({ entrypoint, root: artifact, entry: 'third.js' }),
  ).rejects.toThrow('collision refused');
  expect(await readFile(path.join(artifact, RUNTIME_OUTPUTS))).toEqual(inventory);
  await writeFile(sharedPath, sharedBytes);
  const retained = path.join(root, 'retained');
  await mkdir(retained);
  await retainRuntimeProgram({
    source: artifact,
    root: retained,
    entry: 'program.js',
    retainedEntry: 'observer.js',
  });
  await rm(artifact, { recursive: true });
  await rm(entrypoint);
  const result = await run(
    ['bun', '--no-install', path.join(retained, 'observer.js')],
    retained,
  );
  if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('native process ok');
  expect(await readFile(path.join(retained, 'native-probe'), 'utf8')).toBe('native');
  await writeArtifactChecksums(retained, await runtimeArtifactFiles(retained));
  for (const file of [
    'observer.js',
    ...rows.filter((row) => row.file.endsWith('.node')).map((row) => row.file),
  ]) {
    const target = path.join(retained, file);
    const bytes = await readFile(target);
    await writeFile(target, Buffer.concat([bytes, Buffer.from('corrupt-runtime')]));
    const denied = await run(
      [
        'bash',
        '-c',
        'sha256sum --check --quiet checksums.sha256 && bun --no-install observer.js',
      ],
      retained,
    );
    expect(denied.exitCode).not.toBe(0);
    expect(denied.stdout + denied.stderr).toContain('FAILED');
    await writeFile(target, bytes);
    await rename(target, `${target}.missing`);
    await expect(
      verifyRuntimeProgram({ root: retained, entry: 'observer.js' }),
    ).rejects.toThrow();
    await rename(`${target}.missing`, target);
  }
  await verifyRuntimeProgram({ root: retained, entry: 'observer.js' });
});

test('runtime inventory rejects empty, malformed, traversal, duplicate and conflicting rows', async () => {
  const root = await scratch();
  const hash = 'a'.repeat(64);
  const row = `program.js\t${hash}\tprogram.js\n`;
  for (const text of [
    '',
    'invalid\n',
    `program.js\t${hash}\t../escape.js\n`,
    row + row,
    `${row}other.js\t${'b'.repeat(64)}\tprogram.js\n`,
    row.repeat(513),
  ]) {
    await writeFile(path.join(root, RUNTIME_OUTPUTS), text);
    await expect(readRuntimeOutputs(root)).rejects.toThrow();
  }
  await writeFile(path.join(root, RUNTIME_OUTPUTS), row);
  expect(await readRuntimeOutputs(root)).toHaveLength(1);
  await truncate(path.join(root, RUNTIME_OUTPUTS), 128 * 1024 + 1);
  await expect(readRuntimeOutputs(root)).rejects.toThrow('byte budget');
});

test('runtime verification refuses symbolic inventory, roots, directories and oversized regular output', async () => {
  const root = await scratch();
  const hash = createHash('sha256').update('content').digest('hex');
  await mkdir(path.join(root, 'runtime-assets'));
  await writeFile(path.join(root, 'program.js'), 'content');
  await writeFile(path.join(root, 'runtime-assets/sidecar.node'), 'content');
  await writeFile(
    path.join(root, RUNTIME_OUTPUTS),
    `program.js\t${hash}\tprogram.js\nprogram.js\t${hash}\truntime-assets/sidecar.node\n`,
  );
  await verifyRuntimeProgram({ root, entry: 'program.js' });
  const alias = path.join(root, 'root-alias');
  await symlink(root, alias);
  await expect(readRuntimeOutputs(alias)).rejects.toThrow('root refused');
  await rename(path.join(root, RUNTIME_OUTPUTS), path.join(root, 'inventory.original'));
  await symlink('inventory.original', path.join(root, RUNTIME_OUTPUTS));
  await expect(readRuntimeOutputs(root)).rejects.toThrow('regular file');
  await rm(path.join(root, RUNTIME_OUTPUTS));
  await rename(path.join(root, 'inventory.original'), path.join(root, RUNTIME_OUTPUTS));
  await rename(path.join(root, 'runtime-assets'), path.join(root, 'original-assets'));
  await symlink('original-assets', path.join(root, 'runtime-assets'));
  await expect(verifyRuntimeProgram({ root, entry: 'program.js' })).rejects.toThrow(
    'directory refused',
  );
  await rm(path.join(root, 'runtime-assets'));
  await rename(path.join(root, 'original-assets'), path.join(root, 'runtime-assets'));
  await truncate(path.join(root, 'program.js'), 64 * 1024 * 1024 + 1);
  await expect(verifyRuntimeProgram({ root, entry: 'program.js' })).rejects.toThrow(
    'byte budget',
  );
});

test('a real launcher refuses corrupt or missing JS/native sidecars before runner execution and keeps the predecessor', async () => {
  const source = await scratch();
  const runtime = path.join(source, 'runtime');
  await mkdir(runtime);
  const predecessor = 'a'.repeat(40);
  const target = 'b'.repeat(40);
  await mkdir(path.join(runtime, 'releases', predecessor), { recursive: true });
  await symlink(
    path.join(runtime, 'releases', predecessor),
    path.join(runtime, 'current'),
  );
  const projectRoot = path.join(source, 'project');
  await mkdir(projectRoot);
  const entrypoint = path.join(projectRoot, 'runner.ts');
  await writeFile(
    entrypoint,
    `import {createManagedFileBoundary,writeFileAtomic} from ${JSON.stringify(fileURLToPath(import.meta.resolve('stitchkit/files')))}; import {runNativeCommand} from ${JSON.stringify(fileURLToPath(import.meta.resolve('stitchkit/process')))}; const command=Bun.argv[2]; const runtime=${JSON.stringify(runtime)}; if(command==='lock-file') console.log(runtime+'/.deploy.lock'); else if(command==='lock-wait-seconds') console.log('1'); else if(command==='runtime-root') console.log(runtime); else if(command==='launcher-settings') console.log(runtime+'/.deploy.lock\\n1\\n'+runtime); else { const boundary=await createManagedFileBoundary({root:runtime}); await writeFileAtomic(runtime+'/executed','native mutation',{replace:true}); const bytes=await boundary.read('executed',{rejectSymlinks:true,singleLink:true,stable:true}); if(new TextDecoder().decode(bytes.bytes)!=='native mutation')throw Error('native file read failed'); const r=await runNativeCommand({executable:process.execPath,args:['-e','console.log("native process")'],cwd:runtime,envPolicy:'ambient',capture:true,timeoutMs:5000,maxOutputBytes:65536}); if(r.exitCode!==0)throw Error('native child failed'); }`,
  );
  const template = path.join(source, 'artifact');
  const config = defineReleaseDeployConfig({
    project: { ...portableProject, runtimeRoot: runtime, lockWaitSeconds: 1 },
    projectRoot,
    artifactRoot: template,
    runnerEntrypoint: entrypoint,
  });
  await buildReleaseArtifact(config, target);
  await writeFile(path.join(template, 'release-plan.json'), '{}');
  await writeFile(path.join(template, 'source.bundle'), 'source fixture');
  const original = await readFile(path.join(template, 'release-runner.js'));
  const hash = createHash('sha256').update('sidecar').digest('hex');
  await mkdir(path.join(template, 'runtime-assets'), { recursive: true });
  await writeFile(path.join(template, 'runtime-assets/runner-sidecar.js'), 'sidecar');
  await writeFile(
    path.join(template, RUNTIME_OUTPUTS),
    (await readFile(path.join(template, RUNTIME_OUTPUTS), 'utf8')) +
      `release-runner.js\t${hash}\truntime-assets/runner-sidecar.js\n`,
  );
  await writeArtifactChecksums(template, [
    ...(await releaseArtifactFiles(template)),
    'release-plan.json',
    'source.bundle',
  ]);
  const native = (await readRuntimeOutputs(template)).find((row) =>
    row.file.endsWith('.node'),
  );
  if (!native) throw new Error('Native output missing');
  for (const file of [
    'release-runner.js',
    'runtime-assets/runner-sidecar.js',
    native.file,
  ]) {
    for (const missing of [false, true]) {
      const staging = path.join(
        await scratch('stitchdevkit-release-runtime-control-'),
        'state/runtime/runners',
        target,
      );
      await cp(template, staging, { recursive: true });
      const candidate = path.join(staging, file);
      if (missing) await rm(candidate);
      else await writeFile(candidate, 'corrupt');
      const result = await run(
        ['bash', path.join(staging, 'release-launcher.sh'), '--sha', target],
        source,
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout + result.stderr).toContain('FAILED');
      expect(await Bun.file(path.join(runtime, 'executed')).exists()).toBe(false);
      expect(
        (await run(['readlink', path.join(runtime, 'current')], source)).stdout.trim(),
      ).toBe(path.join(runtime, 'releases', predecessor));
    }
  }
  expect(await readFile(path.join(template, 'release-runner.js'))).toEqual(original);
  const bin = path.join(source, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'systemd-run'), '#!/bin/bash\nexit 0\n');
  await chmod(path.join(bin, 'systemd-run'), 0o755);
  const staging = path.join(
    await scratch('stitchdevkit-release-runtime-positive-'),
    'state/runtime/runners',
    target,
  );
  await cp(template, staging, { recursive: true });
  const positive = await run(
    ['bash', path.join(staging, 'release-launcher.sh'), '--sha', target],
    source,
    { PATH: `${bin}:${Bun.env.PATH}` },
  );
  if (positive.exitCode !== 0) throw new Error(positive.stderr || positive.stdout);
  expect(positive.exitCode).toBe(0);
  expect(await readFile(path.join(runtime, 'executed'), 'utf8')).toBe('native mutation');
  const persisted = path.join(runtime, 'state/runtime/runners', target);
  await verifyRuntimeProgram({ root: persisted, entry: 'release-runner.js' });
  expect(
    (await readRuntimeOutputs(persisted)).filter((row) => row.file.endsWith('.node')),
  ).toHaveLength(2);
  expect(
    (
      await run(
        [
          'bash',
          '-c',
          'sha256sum --check --quiet checksums.sha256 && bun --no-install release-runner.js gc',
        ],
        persisted,
      )
    ).exitCode,
  ).toBe(0);
});

/*
 * A program built without the packaging plugin carries StitchKit's default Darwin loader, which
 * refuses the addon inside a bundle. Verification reads that off the bytes, with StitchKit's own
 * classification, and the same program built by the public builder is not refused.
 */
test('a program carrying an unpackaged Darwin loader is refused, and the one the builder made is not', async () => {
  const root = await scratch();
  const entrypoint = path.join(root, 'entry.ts');
  await writeFile(
    entrypoint,
    `import {observeProcessInstance} from ${JSON.stringify(fileURLToPath(import.meta.resolve('stitchkit/process')))}; console.log(JSON.stringify(await observeProcessInstance(process.pid)));`,
  );
  const artifact = path.join(root, 'artifact');
  await buildRuntimeProgram({ entrypoint, root: artifact, entry: 'program.js' });
  await verifyRuntimeProgram({ root: artifact, entry: 'program.js' });

  const raw = path.join(root, 'unpackaged.js');
  await requireProcess(
    ['bun', 'build', entrypoint, '--target=bun', '--outfile', raw],
    root,
  );
  const bytes = await readFile(raw);
  expect(inspectNativeArtifact(bytes)).toBe('unpackaged');
  const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(path.join(artifact, 'program.js'), bytes);
  const inventory = (await readFile(path.join(artifact, RUNTIME_OUTPUTS), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => {
      const [entry, , file] = line.split('\t');
      return file === 'program.js' ? `${entry}\t${digest}\t${file}` : line;
    });
  await writeFile(path.join(artifact, RUNTIME_OUTPUTS), `${inventory.join('\n')}\n`);
  await expect(
    verifyRuntimeProgram({ root: artifact, entry: 'program.js' }),
  ).rejects.toThrow('runtime-program-native-unpackaged');
});
