#!/usr/bin/env -S bun --no-env-file

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ambientEnvironmentWith, BUN_INSPECTOR_STRIPPED_ENVIRONMENT } from './command.ts';
import { DEVKIT_VERIFY_USAGE, parseDevkitVerifyArgs } from './consumer-verify-args.ts';
import {
  assertInstalledSdkDependencyPins,
  SdkMetadataSchema,
} from './installed-sdk-provider.ts';
import { loadOnDemand } from './load-on-demand.ts';
import { NODE_RUN_ENVIRONMENT } from './node-run-environment.ts';
import { devkitPackageRoot } from './package-root.ts';
import { runTerminalCommand } from './terminal-command.ts';

const parsed = parseDevkitVerifyArgs(Bun.argv.slice(2));
if (parsed.mode === 'help') {
  console.log(DEVKIT_VERIFY_USAGE);
  process.exit(0);
}

// The emitted verifier admits tool dependency pins before loading its command graph.
if (!fileURLToPath(import.meta.url).endsWith('.ts')) {
  await assertInstalledSdkDependencyPins(
    devkitPackageRoot,
    SdkMetadataSchema.parse(
      JSON.parse(await readFile(path.join(devkitPackageRoot, 'package.json'), 'utf8')),
    ),
  );
}

/**
 * Set by this command on the copy of itself it starts through `devkit-run`: that copy was
 * already led through the node's place and runs the gate. On a node that declares no run envelope
 * `devkit-run` names no held run (`DEVKIT_NODE_RUN`), so without this mark the copy
 * started itself again, and that one again, without end.
 */
const GATE_ADMITTED_ENVIRONMENT = 'DEVKIT_GATE_ADMITTED';

/**
 * A gate is heavy work on a shared node, so it stands in the node's line like every other: outside
 * a run place this command runs itself again through `devkit-run`, which waits for the place
 * and starts it inside; the stages the gate starts find that place held and take no second one.
 */
async function gateInNodeRunPlace(root: string): Promise<number> {
  const { bin } = SdkMetadataSchema.parse(
    JSON.parse(await readFile(path.join(devkitPackageRoot, 'package.json'), 'utf8')),
  );
  const runner = typeof bin === 'object' ? bin['devkit-run'] : undefined;
  if (!runner) throw new Error('devkit-run is not a bin of this DevKit package');
  return runTerminalCommand({
    argv: [
      process.execPath,
      '--no-env-file',
      path.join(devkitPackageRoot, runner),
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

if (parsed.mode === 'gate') {
  /* The declared gate, run once with its attestation, and what the consumer's state is afterwards. */
  const { inspectSelf } = await loadOnDemand(() => import('./accountability/inspect.ts'));
  const { reusedGateBeforePlace, verifySelf } = await loadOnDemand(
    () => import('./accountability/verify.ts'),
  );
  const root = parsed.consumerRoot ?? process.cwd();
  const report = async (verified: object) =>
    console.log(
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
      process.exit(0);
    }
    console.error(`devkit-verify: the gate runs: ${reused.reason}`);
    process.exit(await gateInNodeRunPlace(path.resolve(root)));
  }
  await report(await verifySelf({ root }));
  process.exit(0);
}

if (parsed.mode === 'signed-release') {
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
  console.log(JSON.stringify(verified, null, 2));
  process.exit(0);
}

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
  console.log(JSON.stringify(release, null, 2));
} else {
  console.log(JSON.stringify(verified, null, 2));
}
