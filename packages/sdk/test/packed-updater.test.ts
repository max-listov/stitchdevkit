import { expect, test } from 'bun:test';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import metadata from '../package.json';
import { extractTargetUpdater } from '../src/consumer-update/bootstrap.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { moduleSpecifiers } from '../src/module-specifiers.ts';
import { packageNameOf } from '../src/package-name.ts';
import { SuiteVerificationResultSchema } from '../src/suite.ts';
import { packDevkitArtifact } from './fixtures/packed-devkit.ts';

const tempRoot = temporaryRoots();

/**
 * The packages the updater's code imports when it loads: its static module graph, followed with
 * the runtime's resolver. A module loaded on demand is not part of the executable (the packer
 * is one), so only the static edges count. The bundler pulls these, and what they import, into
 * the executable, so each owes a notice.
 */
async function packagesImportedBy(entry: string): Promise<Set<string>> {
  const packages = new Set<string>();
  const seen = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const edge of moduleSpecifiers(file, await readFile(file, 'utf8'))) {
      if (edge.typeOnly || edge.dynamic) continue;
      const name = packageNameOf(edge.value);
      if (name !== null) packages.add(name);
      else if (edge.value.startsWith('.')) {
        const resolved = Bun.resolveSync(edge.value, path.dirname(file));
        if (resolved.endsWith('.ts')) queue.push(resolved);
      }
    }
  }
  return packages;
}

/** Packing runs in a subprocess, outside the test worker and its coverage reader. */
test('verified packed updater carries its native output graph without an installation', async () => {
  const scratch = await tempRoot('packed-updater-');
  await packDevkitArtifact(scratch);
  const archive = `stitchdevkit-${metadata.version}.tgz`;
  const suite = SuiteVerificationResultSchema.parse({
    schemaVersion: 1,
    version: metadata.version,
    sourceSha: 'a'.repeat(40),
    suiteDigest: 'b'.repeat(64),
    packages: [
      {
        name: 'stitchdevkit',
        version: metadata.version,
        archive,
        manifest: `${archive}.manifest.json`,
        sha256: 'c'.repeat(64),
        manifestSha256: 'd'.repeat(64),
      },
    ],
  });
  const devkit = suite.packages.find((entry) => entry.name === 'stitchdevkit');
  if (!devkit) throw new Error('Packed updater fixture is missing');
  devkit.sha256 = await fileSha256(path.join(scratch, archive));
  const extracted = await extractTargetUpdater({ staging: scratch, suite });
  const extractionRoot = extracted.scratch.root;
  try {
    const packageRoot = path.join(extractionRoot, 'package');
    const packed = JSON.parse(
      await readFile(path.join(packageRoot, 'package.json'), 'utf8'),
    );
    expect(packed.bin.devkit).toBe('./release/src/devkit-cli.js');
    expect(packed.entrypoints.update).toBe('./lib/entrypoints/update.js');
    expect(packed.peerDependencies).toEqual(metadata.peerDependencies);
    expect(packed.dependencies).toEqual(metadata.dependencies);
    // A fixed mode, independent of the source checkout's recorded mode.
    expect((await stat(extracted.updaterPath)).mode & 0o777).toBe(0o755);
    const outputs = await readdir(path.join(packageRoot, 'lib/entrypoints'));
    const arm64 = outputs.find((name) => /^darwin-arm64-[0-9a-f]{16}\.node$/.test(name));
    expect(outputs.some((name) => /^darwin-x64-[0-9a-f]{16}\.node$/.test(name))).toBe(
      true,
    );
    expect(await readFile(extracted.updaterPath, 'utf8')).toContain(`./${arm64}`);
    const notices = await readFile(
      path.join(packageRoot, 'lib/THIRD_PARTY_NOTICES.txt'),
      'utf8',
    );
    const bundled = await packagesImportedBy(
      path.join(import.meta.dir, '../src/update-cli.ts'),
    );
    // The executable's closure is a decision: a new dependency of the updater is named here.
    expect([...bundled].sort()).toEqual(['jsonc-parser', 'stitchkit', 'yaml', 'zod']);
    for (const dependency of bundled) expect(notices).toContain(`${dependency}@`);
    expect(notices).not.toContain('@biomejs/biome@');
    const dependencies = Object.keys(packed.dependencies);
    expect(
      await Bun.file(path.join(scratch, 'node_modules/yaml/package.json')).exists(),
    ).toBeFalse();
    const { exitCode, stderr } = await runProcess(
      ['bun', '--no-install', extracted.updaterPath, '--invalid-bootstrap-control'],
      scratch,
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Usage: devkit-update');
    for (const dependency of dependencies)
      expect(stderr).not.toContain(`resolving package '${dependency}'`);
  } finally {
    await extracted.scratch.release();
  }
  expect(
    await Bun.file(path.join(extractionRoot, 'package/package.json')).exists(),
  ).toBeFalse();
}, 120_000);
