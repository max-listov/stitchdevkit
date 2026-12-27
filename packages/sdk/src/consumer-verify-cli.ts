#!/usr/bin/env -S bun --no-env-file

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConsumerCheckFailure } from './accountability/consumer-check-failure.ts';
import { ambientEnvironmentWith, BUN_INSPECTOR_STRIPPED_ENVIRONMENT } from './command.ts';
import { DEVKIT_VERIFY_USAGE, parseDevkitVerifyArgs } from './consumer-verify-args.ts';
import { lstatOrNull } from './fs-presence.ts';
import { assertInstalledSdkDependencyPins } from './installed-sdk-provider.ts';
import { loadOnDemand } from './load-on-demand.ts';
import { NODE_RUN_ENVIRONMENT } from './node-run-environment.ts';
import { PACKAGE_PREVIEW_DIR_REL } from './package-preview-contract.ts';
import { devkitPackageRoot, isVirtualPackageRoot } from './package-root.ts';
import { SdkMetadataSchema } from './sdk-provider-resolution.ts';
import { runTerminalCommand } from './terminal-command.ts';

/**
 * Set by this command on the copy of itself it starts through `devkit run`: that copy was
 * already led through the node's place and runs the gate. On a node that declares no run envelope
 * `devkit run` names no held run (`DEVKIT_NODE_RUN`), so without this mark the copy
 * started itself again, and that one again, without end.
 */
const GATE_ADMITTED_ENVIRONMENT = 'DEVKIT_GATE_ADMITTED';

/**
 * A gate is heavy work on a shared node, so it stands in the node's line like every other: outside
 * a run place this command runs itself again through `devkit run`, which waits for the place
 * and starts it inside; the stages the gate starts find that place held and take no second one.
 */
async function gateInNodeRunPlace(root: string): Promise<number> {
  const { bin } = SdkMetadataSchema.parse(
    JSON.parse(await readFile(path.join(devkitPackageRoot, 'package.json'), 'utf8')),
  );
  const devkitBin = typeof bin === 'object' ? bin.devkit : undefined;
  if (!devkitBin) throw new Error('devkit is not a bin of this DevKit package');
  const devkitEntry = path.join(devkitPackageRoot, devkitBin);
  return runTerminalCommand({
    argv: [
      process.execPath,
      '--no-env-file',
      devkitEntry,
      'run',
      '--label',
      'gate',
      '--kind',
      'verify',
      '--',
      process.execPath,
      '--no-env-file',
      fileURLToPath(import.meta.url),
      '--gate',
      root,
    ],
    cwd: root,
    environment: ambientEnvironmentWith({
      ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
      [GATE_ADMITTED_ENVIRONMENT]: '1',
    }),
  });
}

export interface VerifyCliOutput {
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

/**
 * A red step of the consumer's gate ends `devkit verify` as one `error:` line and its `Next:`,
 * exit 1; anything else is a defect of the verifier and is thrown on with its stack.
 */
export function consumerCheckFailureExit(
  error: unknown,
  stderr: (line: string) => void,
): number {
  if (!(error instanceof ConsumerCheckFailure)) throw error;
  stderr(`error: ${error.message}`);
  stderr(
    `Next: fix what the ${error.step} step printed above, then run devkit verify --gate again`,
  );
  return 1;
}

/** Run `devkit verify` and return the process exit code. */
export async function runVerifyCli(
  args: readonly string[],
  output: VerifyCliOutput = {},
): Promise<number> {
  const stdout = output.stdout ?? ((line: string) => console.log(line));
  const stderr = output.stderr ?? ((line: string) => console.error(line));
  const parsed = parseDevkitVerifyArgs(args);
  if (parsed.mode === 'help') {
    stdout(DEVKIT_VERIFY_USAGE);
    return 0;
  }

  /*
   * The emitted verifier admits tool dependency pins before loading its command graph. The compiled program has its
   * dependencies inside and no manifest beside it.
   */
  if (
    !fileURLToPath(import.meta.url).endsWith('.ts') &&
    !isVirtualPackageRoot(devkitPackageRoot)
  ) {
    const consumerRoot = path.resolve(parsed.consumerRoot ?? process.cwd());
    // load-on-demand: a consumer without previews reads none.
    const previews =
      (await lstatOrNull(path.join(consumerRoot, PACKAGE_PREVIEW_DIR_REL))) !== null
        ? await (
            await loadOnDemand(() => import('./package-preview.ts'))
          ).packagePreviewPins(consumerRoot)
        : undefined;
    await assertInstalledSdkDependencyPins(
      devkitPackageRoot,
      SdkMetadataSchema.parse(
        JSON.parse(await readFile(path.join(devkitPackageRoot, 'package.json'), 'utf8')),
      ),
      process.execPath,
      previews,
    );
  }

  if (parsed.mode === 'gate') {
    /* The declared gate, run once with its attestation, and what the consumer's state is afterwards. */
    // load-on-demand: the dependency pins are checked before the command graph is loaded.
    const { inspectSelf } = await loadOnDemand(
      () => import('./accountability/inspect.ts'),
    );
    // load-on-demand: the dependency pins are checked before the command graph is loaded.
    const { reusedGateBeforePlace, verifySelf } = await loadOnDemand(
      () => import('./accountability/verify.ts'),
    );
    const root = parsed.consumerRoot ?? process.cwd();
    const report = async (verified: object) =>
      stdout(
        JSON.stringify({ ...verified, state: await inspectSelf({ root }) }, null, 2),
      );
    if (
      Bun.env[NODE_RUN_ENVIRONMENT] === undefined &&
      Bun.env[GATE_ADMITTED_ENVIRONMENT] !== '1'
    ) {
      /* Reusing a recorded run is reading: only a gate that has to run waits for the place. */
      const reused = await reusedGateBeforePlace({ root });
      if (reused.gates === 'reused') {
        await report(reused);
        return 0;
      }
      stderr(`devkit verify: the gate runs: ${reused.reason}`);
      return gateInNodeRunPlace(path.resolve(root));
    }
    try {
      await report(await verifySelf({ root }));
    } catch (error) {
      return consumerCheckFailureExit(error, stderr);
    }
    return 0;
  }

  if (parsed.mode === 'signed-release') {
    // load-on-demand: only `signed-release` reads signatures.
    const { resolveSignedReleasePublicKeyPem, verifySignedNpmConsumerRelease } =
      await loadOnDemand(() => import('./signed-npm-release.ts'));
    const publicKeyPem = await resolveSignedReleasePublicKeyPem({
      ...(parsed.releaseKeyPath !== undefined
        ? { releaseKeyPath: parsed.releaseKeyPath }
        : {}),
    });
    const githubToken =
      Bun.env.GH_TOKEN?.trim() || Bun.env.GITHUB_TOKEN?.trim() || undefined;
    const verified = await verifySignedNpmConsumerRelease({
      ...(parsed.consumerRoot !== undefined ? { root: parsed.consumerRoot } : {}),
      publicKeyPem,
      repository: parsed.repository,
      ...(parsed.githubApiBaseUrl !== undefined
        ? { githubApiBaseUrl: parsed.githubApiBaseUrl }
        : {}),
      ...(githubToken ? { githubToken } : {}),
    });
    stdout(JSON.stringify(verified, null, 2));
    return 0;
  }

  // load-on-demand: the dependency pins are checked before the command graph is loaded.
  const { verifyInstalledConsumerRelease } = await loadOnDemand(
    () => import('./consumer-verify.ts'),
  );
  /* A machine with no approved key of its own, as a hosted check is, names the key it holds the release to. */
  const verified = await verifyInstalledConsumerRelease(
    parsed.consumerRoot,
    parsed.trustKeyPath ? await readFile(parsed.trustKeyPath, 'utf8') : undefined,
  );
  if (verified.source === 'origin-suite') {
    const { record: _record, ...release } = verified;
    stdout(JSON.stringify(release, null, 2));
  } else {
    stdout(JSON.stringify(verified, null, 2));
  }
  return 0;
}

if (import.meta.main) {
  process.exit(await runVerifyCli(Bun.argv.slice(2)));
}
