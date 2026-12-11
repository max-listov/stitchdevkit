import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { artifactFilesHeld } from '../artifact/hermetic-artifact.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { staticServingOf } from '../contract/static-site.ts';
import {
  readReleaseControlStatus,
  requestReleaseCancellation,
} from '../engine/control.ts';
import { deployLockFile } from '../engine/layout.ts';
import {
  readReleaseArtifactManifest,
  releaseHeldByNode,
} from '../engine/release-artifact.ts';
import { assertCanonicalRuntimeRoot } from '../engine/runtime-root-canonical.ts';
import { assertSealedPlanFits } from '../engine/sealed-plan-admission.ts';
import { installedEffectiveConfig } from '../engine/stages/activation-route-surface.ts';
import { prepareFirstHostNode } from '../node/first-host-prepare.ts';
import {
  appendObservationEvent,
  compactObservationJournal,
  readObservationJournal,
} from '../node/observation/observation-journal.ts';
import { recordOperatorOutcomes } from '../node/observation/operator-outcome-record.ts';
import { ServingCompositionRefusal } from '../plan/serving-composition-refusal.ts';
import { createActiveRuntimeManifestInventoryReader } from '../read-only/active-runtime-manifest-inventory.ts';
import { createReleaseLogArtifactReader } from '../release/log-artifact.ts';
import { reconcileVerifiedReleaseEvents } from '../release/verified-release-event.ts';
import { createVerifiedReleaseReceiptReader } from '../release/verified-release-receipt.ts';
import { servedSitePages } from '../static-site/site-addresses.ts';
import { inspectStaticSiteHost } from '../static-site/static-site-host-readiness.ts';
import type { RunnerCommand } from './runner-command.ts';
import { nodeObservationStateRootOfThisMachine } from './runner-node-context.ts';

/** The value that follows a flag, or nothing when the flag is not there. */
function optionValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}

/** Every value that follows a flag that may repeat, in order. */
function optionValues(args: readonly string[], flag: string): string[] {
  return args.flatMap((value, index) => (args[index - 1] === flag ? [value] : []));
}

/** The reads and journal operations a node asks of a release runtime root; each prints one JSON document. */
export const INSPECTION_COMMANDS: Readonly<Record<string, RunnerCommand>> = {
  'lock-file': async ({ project }) => {
    /* The first question every node script asks before it writes, so the refusal comes first too. */
    await assertCanonicalRuntimeRoot(releaseRuntimeRoot(project));
    /* Machine-captured scalars bypass `console.log` value styling so `FORCE_COLOR=1` never emits ANSI escapes. */
    process.stdout.write(`${deployLockFile(releaseRuntimeRoot(project))}\n`);
  },
  'lock-wait-seconds': async ({ project }) => {
    process.stdout.write(`${project.lockWaitSeconds}\n`);
  },
  'runtime-root': async ({ project }) => {
    process.stdout.write(`${releaseRuntimeRoot(project)}\n`);
  },
  /**
   * The three scalars the launcher reads before it locks, in one load of the runner: the lock file,
   * the lock wait in seconds and the runtime root, one per line. Three separate loads of the whole
   * engine cost a release on its node 0.5–0.9 s, on every deploy.
   */
  'launcher-settings': async ({ project }) => {
    const runtimeRoot = releaseRuntimeRoot(project);
    await assertCanonicalRuntimeRoot(runtimeRoot);
    process.stdout.write(
      `${deployLockFile(runtimeRoot)}\n${project.lockWaitSeconds}\n${runtimeRoot}\n`,
    );
  },
  'active-runtime-manifest-read': async ({ project, args }) => {
    if (
      args.length !== 1 &&
      !(args.length === 3 && args[1] === '--max-bytes' && args[2])
    ) {
      throw new Error('active-runtime-manifest-read accepts only --max-bytes VALUE');
    }
    console.log(
      JSON.stringify(
        await createActiveRuntimeManifestInventoryReader({
          runtimeRoot: releaseRuntimeRoot(project),
        })({
          maxBytes: args.length === 1 ? undefined : Number(args[2]),
        }),
      ),
    );
  },
  'observation-read': async ({ project, args }) => {
    const after = args.includes('--after') ? optionValue(args, '--after') : null;
    const limit = optionValue(args, '--limit');
    const page = await readObservationJournal({
      runtimeRoot: releaseRuntimeRoot(project),
      afterCursor: after,
      limit: args.includes('--limit') ? Number(limit) : undefined,
    });
    console.log(JSON.stringify(page));
  },
  'observation-receipt-read': async ({ project, args }) => {
    const cursor = optionValue(args, '--cursor');
    const sha256 = optionValue(args, '--digest');
    const attemptId = optionValue(args, '--attempt');
    const maxBytes = optionValue(args, '--max-bytes');
    if (!cursor || !sha256 || !attemptId) {
      throw new Error(
        'observation-receipt-read requires --cursor, --digest and --attempt',
      );
    }
    console.log(
      JSON.stringify(
        await createVerifiedReleaseReceiptReader({
          runtimeRoot: releaseRuntimeRoot(project),
        })({
          cursor,
          sha256,
          attemptId,
          maxBytes: args.includes('--max-bytes') ? Number(maxBytes) : undefined,
        }),
      ),
    );
  },
  'release-log-read': async ({ project, args }) => {
    let cursor: string | undefined;
    let sha256: string | undefined;
    let attemptId: string | undefined;
    let afterLine: string | undefined;
    let maxBytes: number | undefined;
    let maxLines: number | undefined;
    for (let index = 1; index < args.length; index += 2) {
      const flag = args[index];
      const value = args[index + 1];
      if (!flag || !value) {
        throw new Error(`release-log-read option requires a value: ${flag}`);
      }
      if (flag === '--cursor') cursor = value;
      else if (flag === '--digest') sha256 = value;
      else if (flag === '--attempt') attemptId = value;
      else if (flag === '--after') afterLine = value;
      else if (flag === '--max-bytes') maxBytes = Number(value);
      else if (flag === '--max-lines') maxLines = Number(value);
      else throw new Error(`Unknown release-log-read option: ${flag}`);
    }
    if (!cursor || !sha256 || !attemptId) {
      throw new Error('release-log-read requires --cursor, --digest and --attempt');
    }
    console.log(
      JSON.stringify(
        await createReleaseLogArtifactReader({
          runtimeRoot: releaseRuntimeRoot(project),
        })({
          cursor,
          sha256,
          attemptId,
          afterLine: afterLine ?? null,
          maxBytes,
          maxLines,
        }),
      ),
    );
  },
  'observation-append': async ({ project, args }) => {
    const event = args[1];
    if (!event) throw new Error('observation-append requires one JSON event');
    console.log(
      JSON.stringify(
        await appendObservationEvent(releaseRuntimeRoot(project), JSON.parse(event)),
      ),
    );
  },
  /*
   * The operator's record of releases this node never saw, delivered as a file beside the runner:
   * a release refused before its launcher was invoked has no attempt here, so nothing else would
   * ever tell this deployment's journal about it.
   */
  'observation-operator-record': async ({ project, args, capabilities }) => {
    const file = optionValue(args, '--events-file');
    if (!file) throw new Error('observation-operator-record requires --events-file FILE');
    console.log(
      JSON.stringify(
        await recordOperatorOutcomes({
          runtimeRoot: releaseRuntimeRoot(project),
          identity: resolveReleaseObservationIdentity(project),
          stateRoot: await nodeObservationStateRootOfThisMachine(
            project,
            capabilities.targetRoot,
          ),
          delivery: JSON.parse(await readFile(file, 'utf8')),
        }),
      ),
    );
  },
  'observation-compact': async ({ project, args }) => {
    console.log(
      JSON.stringify(
        await compactObservationJournal({
          runtimeRoot: releaseRuntimeRoot(project),
          retain: Number(args[1]),
        }),
      ),
    );
  },
  'observation-reconcile': async ({ project }) => {
    console.log(
      JSON.stringify(await reconcileVerifiedReleaseEvents(releaseRuntimeRoot(project))),
    );
  },
  cancel: async ({ project, args }) => {
    const sha = optionValue(args, '--sha');
    if (!sha) throw new Error('cancel --sha requires the active release SHA');
    const control = await requestReleaseCancellation({
      runtimeRoot: releaseRuntimeRoot(project),
      sha,
    });
    console.log(
      `✓ cancellation requested: ${control.sha} attempt=${control.attemptId} pid=${control.pid} stage=${control.stage}`,
    );
  },
  /*
   * What a transport asks before it sends an artifact: which of its files the release this node
   * serves already holds, by content. The answer is the list that need not travel.
   */
  'artifact-held': async ({ project, args }) => {
    const artifactRoot = optionValue(args, '--release-artifact');
    if (!artifactRoot)
      throw new Error('artifact-held --release-artifact requires the staged artifact');
    const manifest = await readReleaseArtifactManifest(artifactRoot);
    /* A plan this node sealed the commit's release for differently is refused before any byte travels. */
    const planFile = optionValue(args, '--plan-file');
    if (planFile) {
      try {
        await assertSealedPlanFits({
          runtimeRoot: releaseRuntimeRoot(project),
          sha: manifest.identity.release.sha,
          planFile,
        });
      } catch (error) {
        if (!(error instanceof ServingCompositionRefusal)) throw error;
        console.log(
          JSON.stringify({
            schema: 'artifact-held/v2',
            release: null,
            held: [],
            served: null,
            refusal: { code: error.code, detail: error.message },
          }),
        );
        return;
      }
    }
    const heldRoot = await releaseHeldByNode(
      releaseRuntimeRoot(project),
      manifest.identity.release.sha,
    );
    /* A site's delivery names the site: the node answers which of its pages it serves today. */
    const siteDomains = optionValues(args, '--site-domain');
    const serving = staticServingOf(project);
    if (siteDomains.length > 0 && serving === null)
      throw new Error(
        'artifact-held --site-domain names a site this project does not serve',
      );
    console.log(
      JSON.stringify({
        schema: 'artifact-held/v2',
        release: heldRoot === null ? null : path.basename(heldRoot),
        held: await artifactFilesHeld(heldRoot, manifest),
        served:
          siteDomains.length === 0 || serving === null
            ? null
            : await servedSitePages({
                runtimeRoot: releaseRuntimeRoot(project),
                domains: siteDomains,
                rules: serving,
                effectiveConfig: installedEffectiveConfig,
              }),
      }),
    );
  },
  /* Whether this node is ready for the first release of a site; changes nothing. */
  'site-readiness': async ({ project, args }) => {
    const domains = optionValues(args, '--domain');
    if (domains.length === 0)
      throw new Error('site-readiness --domain requires the names of the site');
    console.log(JSON.stringify(await inspectStaticSiteHost({ project, domains })));
  },
  /*
   * Idempotent first-host provisioning: bare repository, runtime/state roots and empty product registry.
   * Lives in `INSPECTION_COMMANDS` so `runner.ts` resolves the node-assigned runtime root; callers must
   * hold the deployment lock (e.g. `runServingRunner({ lock: true })`) so it cannot race a release.
   */
  'prepare-first-host': async ({ project }) => {
    console.log(JSON.stringify(await prepareFirstHostNode({ project })));
  },
  'control-status': async ({ project }) => {
    console.log(
      JSON.stringify(await readReleaseControlStatus(releaseRuntimeRoot(project))),
    );
  },
};
