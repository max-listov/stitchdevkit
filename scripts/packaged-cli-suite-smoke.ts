import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import workspaceMetadata from '../package.json';
import { extractTargetUpdater } from '../packages/sdk/src/consumer-update/bootstrap.ts';
import {
  ConsumerInstallDeclarationSchema,
  createConsumerInstallPlan,
} from '../packages/sdk/src/consumer-update/install.ts';
import { ConsumerUpdateResultSchema } from '../packages/sdk/src/consumer-update/schemas.ts';
import { DEVKIT_PACKAGE_NAME } from '../packages/sdk/src/package-identity.ts';
import { ReleaseOriginReadOutcomeSchema } from '../packages/sdk/src/release-origin-contract.ts';
import { acquireRunScratch } from '../packages/sdk/src/run-scratch.ts';
import {
  readSuiteManifest,
  SuiteVerificationResultSchema,
} from '../packages/sdk/src/suite.ts';
import {
  runInstalledCli,
  runInstalledEntrypoint,
  writeSmokeOriginProfile,
} from './packaged-cli-smoke.ts';
import {
  requirePackagedCommand,
  runPackagedCommand,
  withPackagedEnvironment,
} from './packaged-command.ts';
import { verifyPackagedConsumerNext } from './packaged-consumer-next-smoke.ts';
import { runPackagedDeclarationSmoke } from './packaged-declaration-smoke.ts';
import { runPackagedSuiteIsolationSmoke } from './packaged-suite-isolation-smoke.ts';

/** Probes of the CLI lane: a dry-run, an isolated updater and a refusal each finish in seconds; an install is bounded by the network. */
const SMOKE_COMMAND_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;

/** Exercise successful read/plan commands against a locally signed suite, without applying it. */
export async function runPackagedCliSuiteSmoke(input: {
  installedRoot: string;
  suiteManifestPath: string;
  originRoot: string;
  trustKeyPath: string;
}): Promise<void> {
  const scratch = await acquireRunScratch({ prefix: 'packed-cli-suite' });
  const nodeRoot = path.join(scratch.root, 'node-root');
  await writeSmokeOriginProfile({ nodeRoot, ...input });
  try {
    await withPackagedEnvironment({ DEVKIT_NODE_ROOT: nodeRoot }, () =>
      lane(input, scratch.root),
    );
  } finally {
    await scratch.release();
  }
}

async function lane(
  input: {
    installedRoot: string;
    suiteManifestPath: string;
    originRoot: string;
    trustKeyPath: string;
  },
  scratchRoot: string,
): Promise<void> {
  {
    const suite = await readSuiteManifest(input.suiteManifestPath);
    const entrypoints: Record<string, string> = {
      'stitchdevkit-suite': 'suite',
      'stitchdevkit-origin': 'origin',
      'devkit-update': 'update',
    };
    async function command(name: string, args: string[]): Promise<unknown> {
      const entrypoint = entrypoints[name];
      const result = entrypoint
        ? await runInstalledEntrypoint(input.installedRoot, entrypoint, args)
        : await runInstalledCli(input.installedRoot, name, args);
      if (result.exitCode !== 0)
        throw new Error(`${name}: ${result.stderr}\n${result.stdout}`);
      return JSON.parse(result.stdout);
    }
    const [verifiedRaw, originRaw] = await Promise.all([
      command('stitchdevkit-suite', ['verify', input.suiteManifestPath]),
      command('stitchdevkit-origin', [
        'read',
        '--origin',
        input.originRoot,
        '--trust-key',
        input.trustKeyPath,
        '--version',
        suite.version,
      ]),
    ]);
    const verified = SuiteVerificationResultSchema.parse(verifiedRaw);
    if (verified.suiteDigest !== suite.suiteDigest)
      throw new Error('CLI suite identity differs');
    const origin = ReleaseOriginReadOutcomeSchema.parse(originRaw);
    if (origin.status !== 'ok' || origin.manifest.suiteDigest !== suite.suiteDigest)
      throw new Error('CLI signed origin identity differs');
    const consumer = path.join(scratchRoot, 'consumer');
    await mkdir(path.join(consumer, '.devkit'), { recursive: true });
    const packageFile = path.join(consumer, 'package.json');
    const initialPackage = JSON.stringify({
      name: 'cli-smoke-consumer',
      private: true,
      devDependencies: {
        '@biomejs/biome': workspaceMetadata.devDependencies['@biomejs/biome'],
        typescript: workspaceMetadata.devDependencies.typescript,
      },
      scripts: {
        verify: 'devkit verify --gate .',
        'quality:check': 'devkit quality check',
      },
    });
    await writeFile(packageFile, initialPackage);
    await mkdir(path.join(consumer, 'src'));
    await writeFile(path.join(consumer, 'src/index.ts'), 'console.log(true);\n');
    await writeFile(
      path.join(consumer, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { noEmit: true, types: [] },
        include: ['src/**/*.ts'],
      }),
    );
    await writeFile(
      path.join(consumer, 'biome.json'),
      JSON.stringify({
        root: true,
        formatter: { enabled: false },
        files: { includes: ['src/**'] },
      }),
    );
    await writeFile(
      path.join(consumer, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/cli-smoke-consumer' },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
      }),
    );
    await writeFile(
      path.join(consumer, 'verify.ts'),
      "import { verifySelf } from 'stitchdevkit'; console.log(JSON.stringify(await verifySelf({root:import.meta.dir})));\n",
    );
    const gate = JSON.stringify({
      schemaVersion: 1,
      commands: ['bun run quality:check'],
    });
    await writeFile(path.join(consumer, '.devkit/gate.json'), gate);
    await requirePackagedCommand(
      ['git', 'init', '-q'],
      consumer,
      SMOKE_COMMAND_TIMEOUT_MS,
    );
    const declaration = ConsumerInstallDeclarationSchema.parse({
      schemaVersion: 1,
      packages: [
        {
          name: DEVKIT_PACKAGE_NAME,
          packageFile: 'package.json',
          section: 'devDependencies',
        },
      ],
    });
    const installFile = path.join(scratchRoot, 'install.json');
    await writeFile(installFile, JSON.stringify(declaration));
    const updateArguments = [
      consumer,
      '--install',
      installFile,
      '--tag',
      `v${suite.version}`,
      '--staging',
      path.join(scratchRoot, 'staging'),
      '--origin',
      input.originRoot,
      '--trust-key',
      input.trustKeyPath,
      '--digest',
      suite.suiteDigest,
      '--dry-run',
      '--json',
    ];
    const resultSchema = z.object({ result: ConsumerUpdateResultSchema });
    function assertDryRun(value: unknown) {
      const outcome = resultSchema.parse(value);
      if (
        outcome.result.mode !== 'dry-run' ||
        outcome.result.next.version !== suite.version
      )
        throw new Error('CLI update did not return a verified dry-run');
      return outcome.result;
    }
    const isolatedUpdateArguments = updateArguments.map((arg, index) =>
      updateArguments[index - 1] === '--staging'
        ? path.join(scratchRoot, 'staging-isolated')
        : arg,
    );
    const [planned] = await Promise.all([
      command('devkit-update', updateArguments).then(assertDryRun),
      // Installed peers cannot satisfy imports in the extracted target's scratch.
      extractTargetUpdater({
        staging: path.dirname(input.suiteManifestPath),
        suite: verified,
      }).then(async (extracted) => {
        try {
          const isolated = await runPackagedCommand(
            ['bun', '--no-install', extracted.updaterPath, ...isolatedUpdateArguments],
            consumer,
            SMOKE_COMMAND_TIMEOUT_MS,
          );
          if (isolated.exitCode !== 0)
            throw new Error(`Isolated target updater failed: ${isolated.stderr}`);
          assertDryRun(JSON.parse(isolated.stdout));
        } finally {
          await extracted.scratch.release();
        }
      }),
    ]);
    if (
      (await readFile(packageFile, 'utf8')) !== initialPackage ||
      (await readFile(path.join(consumer, '.devkit/gate.json'), 'utf8')) !== gate ||
      (await Bun.file(path.join(consumer, '.devkit/dependencies.json')).exists())
    )
      throw new Error('CLI dry-run changed consumer inputs');

    // Construct isolated receipt input for the read-only verifier; no adoption is claimed.
    const plan = await createConsumerInstallPlan({
      consumerRoot: consumer,
      suiteManifestPath: input.suiteManifestPath,
      declaration,
      binding: {
        originRoot: input.originRoot,
        publicKeyPem: await readFile(input.trustKeyPath, 'utf8'),
      },
    });
    const archive = suite.packages[0];
    if (!archive) throw new Error('CLI fixture has no packages');
    await mkdir(path.join(consumer, '.devkit/archives'), { recursive: true });
    await copyFile(
      path.join(path.dirname(input.suiteManifestPath), archive.archive),
      path.join(consumer, '.devkit/archives', archive.archive),
    );
    await writeFile(
      path.join(consumer, '.devkit/dependencies.json'),
      plan.receiptContent,
    );
    const installedPackage = plan.packageContents[packageFile];
    if (!installedPackage) throw new Error('Packed CLI fixture install metadata missing');
    await writeFile(packageFile, installedPackage);
    await requirePackagedCommand(
      ['bun', 'install', '--ignore-scripts', '--prefer-offline'],
      consumer,
      INSTALL_TIMEOUT_MS,
    );
    await verifyPackagedConsumerNext({
      consumerRoot: consumer,
      commands: planned.verification.nextCommands,
      expectedVersion: suite.version,
    });
    const [installedRaw] = await Promise.all([
      command('devkit', ['verify', consumer]),
      runPackagedDeclarationSmoke(consumer),
    ]);
    const installed = z.object({ version: z.string() }).parse(installedRaw);
    if (installed.version !== suite.version)
      throw new Error('CLI receipt release identity differs');
    // Run the mutating isolation check last (`restore: false`) so it does not spend a second
    // `bun install --frozen-lockfile` restoring a scratch consumer that is torn down immediately after.
    await runPackagedSuiteIsolationSmoke({
      consumerRoot: consumer,
      updaterRoot: input.installedRoot,
      updateArguments: updateArguments.filter(
        (argument, index) =>
          argument !== '--install' && updateArguments[index - 1] !== '--install',
      ),
      restore: false,
    });
    await writeFile(
      path.join(consumer, '.devkit/archives', archive.archive),
      'corrupt fixture',
    );
    const [nextRefusal, refused] = await Promise.all([
      runPackagedCommand(
        ['/bin/sh', '-c', planned.verification.nextCommands.join(' && ')],
        consumer,
        SMOKE_COMMAND_TIMEOUT_MS,
      ),
      runInstalledCli(input.installedRoot, 'devkit', ['verify', consumer]),
    ]);
    if (nextRefusal.exitCode === 0 || !nextRefusal.stderr.includes('archive-mismatch'))
      throw new Error('Packed Next accepted altered archive bytes');
    if (refused.exitCode === 0 || !refused.stderr.includes('archive-mismatch'))
      throw new Error('CLI verifier accepted altered archive bytes');
  }
}
