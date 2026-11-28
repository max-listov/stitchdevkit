#!/usr/bin/env bun

import path from 'node:path';
import packageMetadata from '../package.json' with { type: 'json' };
import { readBoundedRegularFile } from './bounded-file.ts';
import { ambientEnvironmentWith } from './command.ts';
import { consumerUpdateApplyHint } from './consumer-update/apply-hint.ts';
import {
  extractTargetUpdater,
  UPDATER_DELEGATION_ENV,
  updaterDelegation,
} from './consumer-update/bootstrap.ts';
import { parseConsumerUpdaterCli } from './consumer-update/cli-contract.ts';
import { fatalReport } from './consumer-update/fatal-report.ts';
import {
  fetchSuite,
  resolveLatestOriginSuiteTag,
  resolveLatestSuiteTag,
} from './consumer-update/fetch.ts';
import { inspectGateAttestation } from './consumer-update/gate-attestation-state.ts';
import { ConsumerInstallDeclarationSchema } from './consumer-update/install.ts';
import {
  readOriginHostLabel,
  readOriginIssuerNode,
} from './consumer-update/origin-host.ts';
import {
  handOffApplyToOwningCommand,
  type OwnerHandoffOutcome,
} from './consumer-update/owner-handoff.ts';
import { formatConsumerUpdateOutcome } from './consumer-update/report.ts';
import { consumerUpdateResult, writtenLockfiles } from './consumer-update/schemas.ts';
import { applyConsumerUpdateWithOwner } from './consumer-update/transaction.ts';
import { planConsumerUpdate } from './consumer-update/update.ts';
import {
  classifyUpdateTarget,
  describeDowngradeRefusal,
  readInstalledSuite,
  resolveUpdateTarget,
} from './consumer-update/update-target.ts';
import {
  ACTION_REQUIRED_EXIT,
  ConsumerUpdateWorkerOutputSchema,
  ownerWorkerExitCode,
} from './consumer-update/worker-outcome.ts';
import { runTerminalCommand } from './terminal-command.ts';

/* A failure this command cannot handle is reported as its reason, not as a frame of the bundle. */
process.on('uncaughtException', (error) => {
  console.error(fatalReport(error));
  process.exit(1);
});

/*
 * The command a consumer runs to adopt a suite. It ships inside the suite, so
 * it needs no DevKit checkout and no knowledge of where one lives — that path
 * was the one thing a consumer could never legitimately know.
 */
const {
  consumerRoot,
  tag,
  staging,
  repository,
  originRoot,
  trustKeyPath,
  expectedSuiteDigest,
  githubFallback,
  allowDowngrade,
  dryRun,
  json,
  installFile,
  align,
  ownerLaunch,
} = parseConsumerUpdaterCli(Bun.argv.slice(2));

if (ownerLaunch) {
  const owned = await applyConsumerUpdateWithOwner(ownerLaunch, planConsumerUpdate);
  if (path.resolve(consumerRoot) !== owned.plan.consumerRoot)
    throw new Error('Consumer update owner root refused');
  console.log(
    JSON.stringify(
      ConsumerUpdateWorkerOutputSchema.parse({
        result: owned.result,
        tag: owned.tag,
        staging: owned.staging,
        followThrough: owned.followThrough,
      }),
      null,
      2,
    ),
  );
  process.exit(
    ownerWorkerExitCode({
      mode: owned.result.mode,
      staleReferences:
        'staleReferences' in owned.result ? owned.result.staleReferences.length : 0,
      followThrough: owned.followThrough,
    }),
  );
}
if (!dryRun) {
  /* An apply the owning command can carry out is passed to it; options only the standalone updater reads are not. */
  const standaloneOnly =
    staging || repository || originRoot || trustKeyPath || expectedSuiteDigest;
  const handoff: OwnerHandoffOutcome =
    standaloneOnly || githubFallback || allowDowngrade
      ? { status: 'no-owning-command' }
      : await handOffApplyToOwningCommand({
          consumerRoot,
          issuerNode: await readOriginIssuerNode(),
          align: align === true,
          tag: tag ?? null,
          installFile: installFile ?? null,
          json: json === true,
        });
  if (handoff.status === 'handed-off') process.exit(handoff.exitCode);
  throw new Error(
    consumerUpdateApplyHint({
      consumerRoot,
      // tolerates: an origin profile or receipt that cannot be read; the label only names a host in the hint, which stands without it.
      originHost: await readOriginHostLabel().catch(() => null),
    }),
  );
}

const publicKeyPem = trustKeyPath
  ? await readBoundedRegularFile(trustKeyPath, 64 * 1024)
  : undefined;
const resolution = await resolveUpdateTarget({
  ...(tag ? { explicitTag: tag } : {}),
  ...(originRoot ? { explicitOriginRoot: originRoot } : {}),
  ...(publicKeyPem ? { explicitPublicKeyPem: publicKeyPem } : {}),
  ...(githubFallback ? { allowMirrorFallback: true } : {}),
  resolveSignedOrigin: (binding) =>
    resolveLatestOriginSuiteTag({
      ...binding,
      ...(expectedSuiteDigest ? { expectedSuiteDigest } : {}),
    }),
  resolveMirror: () => resolveLatestSuiteTag(repository ? { repository } : {}),
});
const resolvedTag = resolution.tag;

/*
 * Refused before staging. Once bytes are unpacked the transaction reports the
 * same shape a real update does, and that is exactly how a stale marker turned
 * into a proposed rollback nobody asked for.
 */
/*
 * `--json` exists so a machine can read the answer. A progress line printed to
 * stdout before the document makes the whole output unparseable, so in that mode
 * progress goes to stderr, where a human running with `--json` still sees it.
 */
const progress = (line: string) => {
  if (json) console.error(line);
  else console.log(line);
};

const installed = await readInstalledSuite(path.resolve(consumerRoot));
if (installed.status === 'corrupt' || installed.status === 'unavailable') {
  const refusal =
    installed.status === 'corrupt'
      ? {
          status: 'installation-corrupt',
          detail: installed.detail,
          remediation:
            'Repair or remove .devkit/dependencies.json and its suite manifest, then run the update again with the version you intend.',
        }
      : {
          status: 'installation-unavailable',
          detail: installed.detail,
          remediation:
            'Make .devkit/dependencies.json and its suite manifest readable by this user, then run the update again; the installed version is unknown, so no downgrade check can run.',
        };
  if (installed.status === 'unavailable') console.error(installed.cause);
  if (json) console.log(JSON.stringify({ result: refusal, tag: resolvedTag }, null, 2));
  else
    console.error(`✗ ${refusal.status}: ${installed.detail}\n  ${refusal.remediation}`);
  process.exit(1);
}
const verdict = classifyUpdateTarget({
  installedVersion: installed.status === 'installed' ? installed.version : null,
  resolution,
  downgradeIntent: allowDowngrade,
});
if (verdict.status === 'downgrade-refused') {
  if (json) console.log(JSON.stringify({ result: verdict, tag: resolvedTag }, null, 2));
  else console.error(`✗ ${describeDowngradeRefusal(verdict)}`);
  process.exit(1);
}
if (resolution.detail) progress(`→ ${resolution.detail}`);
progress(`→ ${resolvedTag} resolved from ${resolution.provenance}`);

const fetched = await fetchSuite({
  tag: resolvedTag,
  ...(staging ? { staging } : {}),
  ...(repository ? { repository } : {}),
  ...(resolution.originRoot ? { originRoot: resolution.originRoot } : {}),
  ...(resolution.publicKeyPem ? { publicKeyPem: resolution.publicKeyPem } : {}),
  ...(expectedSuiteDigest ? { expectedSuiteDigest } : {}),
  ...(githubFallback ? { githubFallback: true } : {}),
});

/*
 * Self-bootstrap. Apply runs whatever updater is installed, so a fix inside
 * the updater can never reach the consumer who needs it — unless the installed
 * updater hands execution to the target's own updater after verifying its
 * bytes. The child sees the same staging (already verified, reused without a
 * network trip) and the delegation marker, which caps the chain at one hop.
 */
if (
  updaterDelegation({
    ownVersion: packageMetadata.version,
    targetVersion: fetched.suite.version,
    delegatedMarker: Bun.env[UPDATER_DELEGATION_ENV],
  })
) {
  const { updaterPath, scratch } = await extractTargetUpdater({
    staging: fetched.staging,
    suite: fetched.suite,
  });
  progress(
    `→ delegating to the ${fetched.suite.version} updater from the verified target suite`,
  );
  let exitCode: number;
  try {
    // The delegate is the interactive command itself: it keeps this terminal and this process
    // group, so its output passes through and a terminal interrupt reaches it.
    exitCode = await runTerminalCommand({
      argv: [
        'bun',
        updaterPath,
        path.resolve(consumerRoot),
        '--tag',
        resolvedTag,
        '--staging',
        fetched.staging,
        ...(repository ? ['--repo', repository] : []),
        ...(originRoot ? ['--origin', originRoot] : []),
        ...(trustKeyPath ? ['--trust-key', trustKeyPath] : []),
        ...(expectedSuiteDigest ? ['--digest', expectedSuiteDigest] : []),
        ...(githubFallback ? ['--github-fallback'] : []),
        ...(allowDowngrade ? ['--allow-downgrade'] : []),
        ...(dryRun ? ['--dry-run'] : []),
        ...(json ? ['--json'] : []),
        ...(installFile ? ['--install', installFile] : []),
        ...(align ? ['--align'] : []),
      ],
      environment: ambientEnvironmentWith({
        [UPDATER_DELEGATION_ENV]: fetched.suite.version,
      }),
    });
  } finally {
    await scratch.release();
  }
  process.exit(exitCode);
}

const { plan, staleReferences, historicalReferences, digestScan } =
  await planConsumerUpdate({
    consumerRoot: path.resolve(consumerRoot),
    suiteManifestPath: fetched.manifestPath,
    releaseOrigin: fetched.origin,
    ...(align ? { align: true } : {}),
    ...(installFile
      ? {
          install: ConsumerInstallDeclarationSchema.parse(
            JSON.parse(await readBoundedRegularFile(installFile, 1024 * 1024)),
          ),
        }
      : {}),
  });
const result = {
  ...consumerUpdateResult(
    plan,
    'dry-run',
    staleReferences,
    digestScan,
    await writtenLockfiles(plan),
    historicalReferences,
  ),
  gateAttestation: await inspectGateAttestation(plan.consumerRoot),
};

/*
 * The staging directory outlives the command, and that is deliberate: a repeated
 * dry run reuses what this one already downloaded and verified, without a second
 * network trip. `--dry-run` reads as a command that leaves nothing behind, so the
 * directory it filled would otherwise be a surprise the next run tripped over — and
 * in `--json` the path is in the document, because that mode prints no such line.
 */
const retained = `verified suite kept in ${fetched.staging}; a repeated dry run reuses it, and removing it forces a fresh download`;
if (!json) {
  console.log(`✓ ${resolvedTag} verified in ${fetched.staging}`);
  console.log(formatConsumerUpdateOutcome(result));
  console.log(`→ ${retained}`);
}

if (json) {
  console.log(
    JSON.stringify(
      ConsumerUpdateWorkerOutputSchema.parse({
        result,
        tag: resolvedTag,
        staging: fetched.staging,
        retained,
      }),
      null,
      2,
    ),
  );
}

/*
 * A stale pin leaves the consumer in a state its own gate will reject, and the
 * updater will not edit it: rewriting a parity pin would forge the check that
 * exists to catch a substituted suite. The preview says so with the code an apply
 * uses for the same state, which is an action to take and not a failed command.
 */
if (result.staleReferences.length > 0) process.exit(ACTION_REQUIRED_EXIT);
