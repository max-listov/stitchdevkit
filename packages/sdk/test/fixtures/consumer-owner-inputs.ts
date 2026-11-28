import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { timedFixture } from '../../../../test/fixtures/fixture-timing.ts';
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
  const controllerBin = path.join(input.root, 'controller');
  await timedFixture('native-controller-compile', () =>
    /*
     * The product's compiler, as the package ships it (`.js`; in this tree Bun reads the `.ts`): on a Mac a
     * plain compile has no Darwin addon and cannot read process identity.
     */
    requireProcess(
      [
        'bun',
        path.join(input.packageRoot, 'release/src/node/commands/multicall-compile.js'),
        input.controllerSource,
        controllerBin,
      ],
      input.cwd,
    ),
  );
  const suites = new Map<string, Promise<{ staging: string; manifestPath: string }>>();
  return {
    controllerBin,
    suite(version: string, updater: boolean, shape: OwnerSuiteShape = {}) {
      const declaration =
        shape.declaration === undefined ? CURRENT_DECLARATION : shape.declaration;
      const worker = shape.worker ?? 'transaction';
      const variant = `${declaration?.ownerProtocol ?? 'silent'}-${declaration?.readsConsumersFrom ?? ''}-${worker}`;
      const key = `${version}-${updater ? 'updater' : 'initial'}-${variant}`;
      let prepared = suites.get(key);
      if (!prepared) {
        prepared = timedFixture(`native-suite-${key}`, () =>
          ownerSuite({ ...input, dependencies, version, updater, declaration, worker }),
        );
        suites.set(key, prepared);
      }
      return prepared;
    },
  };
}

async function ownerSuite(input: {
  root: string;
  packageRoot: string;
  dependencies: Record<string, string>;
  sourceRoot: string;
  version: string;
  updater: boolean;
  declaration: ConsumerUpdateDeclaration | null;
  worker: 'transaction' | 'admission';
}) {
  const staging = path.join(
    input.root,
    `suite-${input.version}-${input.updater ? 'updater' : 'initial'}-${input.declaration?.ownerProtocol ?? 'silent'}-${input.declaration?.readsConsumersFrom ?? ''}-${input.worker}`,
  );
  const packageRoot = path.join(staging, 'package');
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
        'devkit-verify': './src/consumer-verify-cli.js',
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
      const entry = path.join(input.root, `worker-${input.version}-${input.worker}.ts`);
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
        input.root,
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
      ['bun', 'pm', 'pack', '--destination', staging, '--gzip-level', '6', '--quiet'],
      packageRoot,
    );
    const archive = `stitchdevkit-${input.version}.tgz`;
    const sha256 = await fileSha256(path.join(staging, archive));
    const manifest = `${archive}.manifest.json`;
    await writeFile(
      path.join(staging, manifest),
      JSON.stringify({
        name: 'stitchdevkit',
        version: input.version,
        sourceSha: 'a'.repeat(40),
        archive,
        sha256,
      }),
    );
    const manifestPath = path.join(
      staging,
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
              manifestSha256: await fileSha256(path.join(staging, manifest)),
            },
          ],
        }),
      ),
    );
    return { staging, manifestPath };
  } finally {
    await rm(packageRoot, { recursive: true, force: true });
  }
}
