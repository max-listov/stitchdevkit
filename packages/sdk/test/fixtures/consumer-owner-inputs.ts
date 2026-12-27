import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { timedFixture } from '../../../../test/fixtures/fixture-timing.ts';
import { preparedTreeDigest } from '../../../../test/fixtures/prepared-sdk.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import {
  type ConsumerUpdateDeclaration,
  MINIMUM_CONSUMER_RELEASE,
} from '../../src/consumer-update/owner-protocol.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import {
  DependencyMetadataSchema,
  installedDependency,
} from '../../src/installed-dependency.ts';
import { declaredPackageImports } from '../../src/package-declared-imports.ts';
import {
  PACKAGE_IMPORT_INVENTORY,
  PACKED_UPDATER_BIN,
} from '../../src/package-supply-contract.ts';
import {
  AuthorPackageSchema,
  packedPackageMetadata,
} from '../../src/packed-package-metadata.ts';
import { buildOnceUnderHold, publishByRename } from '../../src/process-hold.ts';
import { createSuiteManifest } from '../../src/suite.ts';
import { CURRENT_OWNER_PROTOCOL } from './current-owner-protocol.ts';

/**
 * What a fixture target says about its updater. The declaration is that of this release unless
 * stated; `null` leaves the manifest silent, so the frozen record answers for its version. The
 * `admission` worker takes part in the owner protocol and stops where the transaction would
 * begin: it proves what the controller delivered is read by a worker, not the planner of the
 * consumer layout, which is the target release's own reader.
 */
export type OwnerSuiteShape = {
  declaration?: ConsumerUpdateDeclaration | null;
  worker?: 'transaction' | 'admission';
};
const CURRENT_DECLARATION: ConsumerUpdateDeclaration = {
  ownerProtocol: CURRENT_OWNER_PROTOCOL,
  readsConsumersFrom: MINIMUM_CONSUMER_RELEASE,
};

const CACHE_ROOT = path.join(
  os.tmpdir(),
  `devkit-consumer-owner-${process.getuid?.() ?? 'shared'}`,
);
const BUILD_HOLD_LIMIT_MS = 180_000;
const SCRATCH_ABANDONED_AFTER_MS = 30 * 60 * 1000;
const IDLE_ENTRY_AFTER_MS = 24 * 60 * 60 * 1000;
const RETAINED_CONTROLLERS = 8;
const RETAINED_SUITES = 32;

const PublishedFilesSchema = z.object({ files: z.array(z.string().min(1)).min(1) });
const packageDigests = new Map<string, Promise<string>>();

async function collectFiles(
  root: string,
  options: { published?: boolean; excludedRoot?: string; optional?: boolean } = {},
): Promise<string[]> {
  if (root === options.excludedRoot) return [];
  const entry = await lstat(root).catch((error: unknown) => {
    if (
      options.optional &&
      error instanceof Error &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return null;
    throw error;
  });
  if (entry === null) return [];
  if (entry.isFile())
    return options.published || /\.(?:[cm]?js|tsx?|json)$/.test(root) ? [root] : [];
  if (!entry.isDirectory()) return [];
  const files: string[] = [];
  for (const child of await readdir(root, { withFileTypes: true })) {
    const target = path.join(root, child.name);
    if (target === options.excludedRoot) continue;
    if (child.isDirectory()) files.push(...(await collectFiles(target, options)));
    else if (
      child.isFile() &&
      (options.published || /\.(?:[cm]?js|tsx?|json)$/.test(child.name))
    )
      files.push(target);
  }
  return files.sort();
}

async function optionalFile(file: string): Promise<string[]> {
  try {
    await readFile(file);
    return [file];
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

function installedNodeModulesOf(packageRoot: string): string | null {
  const parent = path.dirname(packageRoot);
  if (path.basename(parent) === 'node_modules') return parent;
  const grandparent = path.dirname(parent);
  return path.basename(parent).startsWith('@') &&
    path.basename(grandparent) === 'node_modules'
    ? grandparent
    : null;
}

async function publishedPackageFiles(packageRoot: string): Promise<string[]> {
  const metadata = PublishedFilesSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );
  const physicalRoot = await realpath(packageRoot);
  const files: string[] = [];
  for (const declared of metadata.files) {
    const target = path.resolve(packageRoot, declared);
    const relative = path.relative(packageRoot, target);
    if (
      !relative ||
      path.isAbsolute(declared) ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`)
    )
      throw new Error(`owner-fixture-source-outside-package: ${declared}`);
    let component = physicalRoot;
    for (const part of relative.split(path.sep)) {
      component = path.join(component, part);
      const info = await lstat(component);
      if (info.isSymbolicLink())
        throw new Error(`owner-fixture-source-not-regular: ${component}`);
    }
    files.push(...(await collectFiles(target, { published: true })));
  }
  return files;
}

async function computePackageInputsDigest(
  packageRoot: string,
  sourceRoot: string,
): Promise<string> {
  const tree = await preparedTreeDigest(packageRoot);
  if (tree !== null) {
    return createHash('sha256')
      .update(
        [
          'prepared-tree',
          tree,
          Bun.version,
          process.platform,
          process.arch,
          path.relative(packageRoot, sourceRoot),
        ].join('\0'),
      )
      .digest('hex')
      .slice(0, 16);
  }
  const files = new Set<string>(await collectFiles(sourceRoot));
  for (const file of await optionalFile(path.join(packageRoot, 'package.json')))
    files.add(file);
  for (const file of await publishedPackageFiles(packageRoot)) files.add(file);
  const workspaceRoot = path.resolve(packageRoot, '../..');
  const installedIn = installedNodeModulesOf(packageRoot);
  if (path.dirname(packageRoot) === path.join(workspaceRoot, 'packages')) {
    for (const file of [
      ...(await optionalFile(path.join(workspaceRoot, 'bun.lock'))),
      ...(await optionalFile(path.join(workspaceRoot, 'package.json'))),
    ])
      files.add(file);
  } else if (installedIn !== null) {
    for (const file of [
      ...(await optionalFile(path.join(path.dirname(installedIn), 'package.json'))),
      ...(await optionalFile(path.join(path.dirname(installedIn), 'bun.lock'))),
      ...(await collectFiles(installedIn, { excludedRoot: packageRoot })),
      ...(await collectFiles(path.join(packageRoot, 'node_modules'), {
        published: true,
        optional: true,
      })),
    ])
      files.add(file);
  }
  const hash = createHash('sha256');
  hash.update(`${Bun.version}\0${process.platform}\0${process.arch}\0`);
  for (const file of [...files].sort()) {
    hash.update(path.relative(packageRoot, file));
    hash.update('\0');
    hash.update(await readFile(file));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

function packageInputsDigest(packageRoot: string, sourceRoot: string): Promise<string> {
  const key = `${packageRoot}\0${sourceRoot}`;
  let cached = packageDigests.get(key);
  if (!cached) {
    cached = computePackageInputsDigest(packageRoot, sourceRoot);
    packageDigests.set(key, cached);
  }
  return cached;
}

interface CacheEntry {
  file: string;
  usedAt: number;
  kind: 'controller' | 'suite' | 'scratch';
}

function selectExpiredCacheEntries(
  entries: readonly CacheEntry[],
  incoming: 'controller' | 'suite' | 'none',
  now: number,
): string[] {
  const remove: string[] = [];
  for (const entry of entries) {
    if (entry.kind === 'scratch' && now - entry.usedAt > SCRATCH_ABANDONED_AFTER_MS)
      remove.push(entry.file);
  }
  const limits: readonly (readonly ['controller' | 'suite', number])[] = [
    ['controller', RETAINED_CONTROLLERS],
    ['suite', RETAINED_SUITES],
  ];
  for (const [kind, limit] of limits) {
    const newestFirst = entries
      .filter((entry) => entry.kind === kind)
      .sort((left, right) => right.usedAt - left.usedAt);
    let kept = incoming === kind ? 1 : 0;
    for (const entry of newestFirst) {
      if (now - entry.usedAt > IDLE_ENTRY_AFTER_MS || kept >= limit) {
        remove.push(entry.file);
        continue;
      }
      kept += 1;
    }
  }
  return remove;
}

async function evictCache(incoming: 'controller' | 'suite' | 'none'): Promise<void> {
  const names = await readdir(CACHE_ROOT).catch((): string[] => []);
  const entries: CacheEntry[] = [];
  for (const name of names) {
    const file = path.join(CACHE_ROOT, name);
    const info = await stat(file).catch(() => null);
    if (!info) continue;
    if (info.isFile() && name.startsWith('controller-') && name.endsWith('.bin'))
      entries.push({ file, usedAt: info.mtimeMs, kind: 'controller' });
    else if (info.isDirectory() && name.startsWith('suite-'))
      entries.push({ file, usedAt: info.mtimeMs, kind: 'suite' });
    else if (info.isDirectory() && name.startsWith('build-'))
      entries.push({ file, usedAt: info.mtimeMs, kind: 'scratch' });
  }
  const stale = selectExpiredCacheEntries(entries, incoming, Date.now());
  for (const file of stale)
    await rm(file, { recursive: true, force: true }).catch(() => undefined);
}

async function controllerCacheKey(
  packageDigest: string,
  controllerSource: string,
): Promise<string> {
  const sourceText = await readFile(controllerSource, 'utf8');
  const hash = createHash('sha256');
  hash.update(
    [
      'owner-controller',
      packageDigest,
      Bun.version,
      process.platform,
      process.arch,
      sourceText,
    ].join('\0'),
  );
  const directory = path.dirname(controllerSource);
  const localImports = new Set<string>();
  for (const match of sourceText.matchAll(
    /(?:from\s+|import\s*\(\s*)(['"])([^'"]+)\1/g,
  )) {
    const specifier = match[2];
    if (!specifier || (!specifier.startsWith('.') && !specifier.startsWith('/')))
      continue;
    const resolved = path.resolve(directory, specifier);
    for (const candidate of [resolved, `${resolved}.ts`, `${resolved}.js`]) {
      const info = await stat(candidate).catch(() => null);
      if (info?.isFile()) {
        localImports.add(candidate);
        break;
      }
    }
  }
  for (const file of [...localImports].sort()) {
    hash.update('\0');
    hash.update(path.basename(file));
    hash.update('\0');
    hash.update(await readFile(file));
  }
  return hash.digest('hex').slice(0, 16);
}

async function ensureCachedController(input: {
  packageRoot: string;
  controllerSource: string;
  cwd: string;
  packageDigest: string;
  destination: string;
}): Promise<void> {
  const key = await controllerCacheKey(input.packageDigest, input.controllerSource);
  const cached = path.join(CACHE_ROOT, `controller-${key}.bin`);
  await buildOnceUnderHold({
    hold: `${cached}.hold`,
    reuse: async () => {
      if (!(await stat(cached).catch(() => null))) return false;
      await utimes(cached, new Date(), new Date()).catch(() => undefined);
      await evictCache('none');
      return true;
    },
    build: async () => {
      await evictCache('controller');
      const scratch = path.join(
        CACHE_ROOT,
        `build-controller-${process.pid}-${randomUUID()}`,
      );
      await mkdir(scratch, { recursive: true });
      try {
        const staged = path.join(scratch, 'controller');
        await timedFixture('native-controller-compile', () =>
          /*
           * The product's compiler, as the package ships it (`.js`; in this tree Bun reads the `.ts`): on a Mac a
           * plain compile has no Darwin addon and cannot read process identity.
           */
          requireProcess(
            [
              'bun',
              path.join(
                input.packageRoot,
                'release/src/node/commands/multicall-compile.js',
              ),
              input.controllerSource,
              staged,
            ],
            input.cwd,
          ),
        );
        await publishByRename(staged, cached);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
    holdLimitMs: BUILD_HOLD_LIMIT_MS,
    expired: (holder) =>
      new Error(
        `owner-controller-hold-expired: ${cached}.hold is held by ${holder ?? 'a process that named no pid'} and ${cached} was never published`,
      ),
  });
  await mkdir(path.dirname(input.destination), { recursive: true });
  await rm(input.destination, { force: true });
  await copyFile(cached, input.destination);
}

/** One physical module graph owns these inputs; each consumer still owns all mutable state. */
export async function prepareOwnerInputs(input: {
  root: string;
  packageRoot: string;
  sourceRoot: string;
  controllerSource: string;
  cwd: string;
}) {
  await mkdir(input.root, { recursive: true });
  // Protocol fixtures own only their actual primitive graph. Full SDK packaging is
  // independently exercised by the source-hidden packed-owner acceptance.
  const author = DependencyMetadataSchema.parse(
    JSON.parse(await readFile(path.join(input.packageRoot, 'package.json'), 'utf8')),
  );
  const dependencies: Record<string, string> = {};
  for (const name of ['stitchkit', 'zod', 'ky']) {
    const installed = await installedDependency(name, input.packageRoot);
    /* A peer of the package is a dependency of the fixture suite, at the version this tree installed. */
    const spec = author.dependencies[name] ?? installed?.metadata.version;
    if (!spec || !installed)
      throw new Error(`Native fixture dependency unavailable: ${name}`);
    dependencies[name] = spec;
  }
  const packageDigest = await packageInputsDigest(input.packageRoot, input.sourceRoot);
  const controllerBin = path.join(input.root, 'devkit');
  await ensureCachedController({
    packageRoot: input.packageRoot,
    controllerSource: input.controllerSource,
    cwd: input.cwd,
    packageDigest,
    destination: controllerBin,
  });
  const workerExecutable = await realpath(process.execPath);
  const [controllerBinDigest, workerExecutableDigest] = await Promise.all([
    fileSha256(controllerBin),
    fileSha256(workerExecutable),
  ]);
  const suites = new Map<string, Promise<{ staging: string; manifestPath: string }>>();
  return {
    controllerBin,
    controllerBinDigest,
    workerExecutable,
    workerExecutableDigest,
    suite(version: string, updater: boolean, shape: OwnerSuiteShape = {}) {
      const declaration =
        shape.declaration === undefined ? CURRENT_DECLARATION : shape.declaration;
      const worker = shape.worker ?? 'transaction';
      const variant = `${declaration?.ownerProtocol ?? 'silent'}-${declaration?.readsConsumersFrom ?? ''}-${worker}`;
      const key = `${version}-${updater ? 'updater' : 'initial'}-${variant}`;
      let prepared = suites.get(key);
      if (!prepared) {
        prepared = cachedOwnerSuite({
          ...input,
          dependencies,
          packageDigest,
          version,
          updater,
          declaration,
          worker,
          timingKey: key,
        });
        suites.set(key, prepared);
      }
      return prepared;
    },
  };
}

async function cachedOwnerSuite(input: {
  root: string;
  packageRoot: string;
  dependencies: Record<string, string>;
  packageDigest: string;
  sourceRoot: string;
  version: string;
  updater: boolean;
  declaration: ConsumerUpdateDeclaration | null;
  worker: 'transaction' | 'admission';
  timingKey: string;
}): Promise<{ staging: string; manifestPath: string }> {
  const suiteHash = createHash('sha256')
    .update(
      [
        'owner-suite',
        input.packageDigest,
        Bun.version,
        process.platform,
        process.arch,
        input.version,
        input.updater ? 'updater' : 'initial',
        input.declaration?.ownerProtocol ?? 'silent',
        input.declaration?.readsConsumersFrom ?? '',
        input.worker,
        JSON.stringify(Object.entries(input.dependencies).sort()),
        await readFile(import.meta.filename, 'utf8'),
      ].join('\0'),
    )
    .digest('hex')
    .slice(0, 16);
  const manifestName = `stitchdevkit-${input.version}.manifest.json`;
  const cached = path.join(CACHE_ROOT, `suite-${suiteHash}`);
  await buildOnceUnderHold({
    hold: `${cached}.hold`,
    reuse: async () => {
      if (!(await stat(path.join(cached, manifestName)).catch(() => null))) return false;
      await utimes(cached, new Date(), new Date()).catch(() => undefined);
      await evictCache('none');
      return true;
    },
    build: async () => {
      await evictCache('suite');
      const scratch = path.join(CACHE_ROOT, `build-suite-${process.pid}-${randomUUID()}`);
      const outputDir = path.join(scratch, 'suite');
      await mkdir(outputDir, { recursive: true });
      try {
        await timedFixture(`native-suite-${input.timingKey}`, () =>
          buildOwnerSuite({
            workRoot: scratch,
            staging: outputDir,
            packageRoot: input.packageRoot,
            dependencies: input.dependencies,
            sourceRoot: input.sourceRoot,
            version: input.version,
            declaration: input.declaration,
            worker: input.worker,
          }),
        );
        await publishByRename(outputDir, cached);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
    holdLimitMs: BUILD_HOLD_LIMIT_MS,
    expired: (holder) =>
      new Error(
        `owner-suite-hold-expired: ${cached}.hold is held by ${holder ?? 'a process that named no pid'} and ${cached} was never published`,
      ),
  });
  const staging = path.join(
    input.root,
    `suite-${input.version}-${input.updater ? 'updater' : 'initial'}-${input.declaration?.ownerProtocol ?? 'silent'}-${input.declaration?.readsConsumersFrom ?? ''}-${input.worker}`,
  );
  await rm(staging, { recursive: true, force: true });
  await cp(cached, staging, { recursive: true });
  return { staging, manifestPath: path.join(staging, manifestName) };
}

async function buildOwnerSuite(input: {
  workRoot: string;
  staging: string;
  packageRoot: string;
  dependencies: Record<string, string>;
  sourceRoot: string;
  version: string;
  declaration: ConsumerUpdateDeclaration | null;
  worker: 'transaction' | 'admission';
}): Promise<void> {
  const packageRoot = path.join(input.workRoot, 'package');
  await mkdir(path.join(packageRoot, 'src'), { recursive: true });
  // The manifest the packer would write, by the packer's own function.
  const packageManifest = packedPackageMetadata(
    AuthorPackageSchema.parse({
      name: 'stitchdevkit',
      version: input.version,
      type: 'module',
      files: ['src', 'lib'],
      exports: { '.': './src/index.js' },
      dependencies: input.dependencies,
      bin: {
        devkit: './src/consumer-verify-cli.js',
      },
      entrypoints: { update: PACKED_UPDATER_BIN },
      ...(input.declaration ? { consumerUpdate: input.declaration } : {}),
    }),
  );
  try {
    await writeFile(
      path.join(packageRoot, 'src/index.js'),
      'export const fixture = true;\n',
    );
    const verifier = path.join(packageRoot, 'src/consumer-verify-cli.js');
    await writeFile(
      verifier,
      `#!/usr/bin/env bun\nimport {readFile} from 'node:fs/promises'; const metadata=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')); if(metadata.version!==${JSON.stringify(input.version)}) throw new Error('Installed fixture version refused'); await Bun.write('consumer-verified',metadata.version);\n`,
    );
    await chmod(verifier, 0o755);
    {
      const entry = path.join(
        input.workRoot,
        `worker-${input.version}-${input.worker}.ts`,
      );
      const prelude = `
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {z} from ${JSON.stringify(Bun.resolveSync('zod', input.packageRoot))};
import {parseConsumerUpdaterCli} from ${JSON.stringify(path.join(input.sourceRoot, 'consumer-update/cli-contract.js'))};
const {consumerRoot:root,ownerLaunch:token} = parseConsumerUpdaterCli(Bun.argv.slice(2));
if (!token) throw new Error('fixture owner invocation missing');
const context = z.object({ stateRoot:z.string(), controllerBin:z.string(), profileInput:z.object({targetRoot:z.string()}), heartbeatIntervalMs:z.number(), admissionWaitMs:z.number().optional() }).parse(JSON.parse(await readFile(path.join(path.dirname(root),'fixture.json'),'utf8')).context);
`;
      const transaction = `
import {applyConsumerUpdateWithOwner} from ${JSON.stringify(path.join(input.sourceRoot, 'consumer-update/transaction.js'))};
import {planConsumerUpdate} from ${JSON.stringify(path.join(input.sourceRoot, 'consumer-update/update.js'))};
import {ConsumerUpdateWorkerOutputSchema} from ${JSON.stringify(path.join(input.sourceRoot, 'consumer-update/worker-outcome.js'))};
const result = await applyConsumerUpdateWithOwner(token, planConsumerUpdate, context);
console.log(JSON.stringify(ConsumerUpdateWorkerOutputSchema.parse({result:result.result,followThrough:result.followThrough})));
`;
      /* Takes the lease, waits for the admission and checks the owner a last time, as the transaction does before it writes; what it writes is a marker. */
      const admission = `
import {withConsumerUpdateOwnerLease} from ${JSON.stringify(path.join(input.sourceRoot, 'consumer-update/owner-worker.js'))};
const admitted = await withConsumerUpdateOwnerLease(token, async ({lease, assertFinal}) => {
  await assertFinal();
  await Bun.write(path.join(root, 'owner-admitted'), lease.launch.suite.version);
  return lease.launch.suite.version;
}, context);
console.log(JSON.stringify({admitted}));
`;
      await writeFile(
        entry,
        input.worker === 'admission' ? prelude + admission : prelude + transaction,
      );
      await mkdir(path.join(packageRoot, 'lib/entrypoints'), { recursive: true });
      const executable = path.join(packageRoot, 'lib/entrypoints/update.js');
      /*
       * Built as the packed updater is: on a Mac the worker reads process identity, and a plain
       * bundle carries no Darwin addon (`STITCHKIT_NATIVE_NOT_PACKAGED`).
       */
      const builder = path.join(
        input.workRoot,
        `build-worker-${input.version}-${input.worker}.ts`,
      );
      await writeFile(
        builder,
        `
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { darwinProgramNativePackaging } from ${JSON.stringify(path.join(input.sourceRoot, 'darwin-native-packaging.js'))};
const [entry, library] = Bun.argv.slice(2);
const native = process.platform === 'darwin'
  ? darwinProgramNativePackaging({ entrypoint: entry, entryPath: 'entrypoints/update.js', directory: 'entrypoints' })
  : null;
const built = await Bun.build({
  entrypoints: [entry],
  target: 'bun',
  outdir: library,
  define: { DEVKIT_PACKAGE_ROOT_FROM_ENTRY: '"../.."' },
  plugins: native ? [native.plugin] : [],
  naming: { entry: 'entrypoints/update.js' },
});
if (!built.success) throw new AggregateError(built.logs, 'fixture worker build failed');
for (const asset of native?.assets ?? []) {
  await mkdir(path.dirname(path.join(library, asset.outputPath)), { recursive: true });
  await writeFile(path.join(library, asset.outputPath), asset.bytes);
}
`,
      );
      await requireProcess(
        ['bun', builder, entry, path.join(packageRoot, 'lib')],
        // The bundle names its entry relative to this directory, so the bytes of one version do not depend on which test's root holds the entry: two files installing the same name and version would otherwise meet in the package manager's cache with different bytes.
        path.dirname(entry),
        { timeoutMs: 120_000 },
      );
      await writeFile(
        executable,
        `#!/usr/bin/env bun\n${await readFile(executable, 'utf8')}`,
      );
      await chmod(executable, 0o755);
    }
    await writeFile(
      path.join(packageRoot, PACKAGE_IMPORT_INVENTORY),
      `${JSON.stringify(await declaredPackageImports(packageRoot, packageManifest), null, 2)}\n`,
    );
    await writeFile(
      path.join(packageRoot, 'package.json'),
      `${JSON.stringify(packageManifest, null, 2)}\n`,
    );
    await requireProcess(
      [
        'bun',
        'pm',
        'pack',
        '--destination',
        input.staging,
        '--gzip-level',
        '6',
        '--quiet',
      ],
      packageRoot,
    );
    const archive = `stitchdevkit-${input.version}.tgz`;
    const sha256 = await fileSha256(path.join(input.staging, archive));
    const manifest = `${archive}.manifest.json`;
    await writeFile(
      path.join(input.staging, manifest),
      JSON.stringify({
        name: 'stitchdevkit',
        version: input.version,
        sourceSha: 'a'.repeat(40),
        archive,
        sha256,
      }),
    );
    const manifestPath = path.join(
      input.staging,
      `stitchdevkit-${input.version}.manifest.json`,
    );
    await writeFile(
      manifestPath,
      JSON.stringify(
        createSuiteManifest({
          version: input.version,
          sourceSha: 'a'.repeat(40),
          packages: [
            {
              name: 'stitchdevkit',
              version: input.version,
              archive,
              manifest,
              sha256,
              manifestSha256: await fileSha256(path.join(input.staging, manifest)),
            },
          ],
        }),
      ),
    );
  } finally {
    await rm(packageRoot, { recursive: true, force: true });
  }
}
