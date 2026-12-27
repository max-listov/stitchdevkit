import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { deployLockFile } from '../engine/layout.ts';
import { assertCanonicalRuntimeRoot } from '../engine/runtime-root-canonical.ts';
import type { RunnerCommand } from './runner-command.ts';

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
// load-on-demand: launcher scalar queries (`launcher-settings`, `lock-file`, `runtime-root`) run on every deploy and must not pull nginx, journal, or artifact readers into startup.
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
    const { createActiveRuntimeManifestInventoryReader } = await loadOnDemand(
      () => import('../read-only/active-runtime-manifest-inventory.ts'),
    );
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
    const { readObservationJournal } = await loadOnDemand(
      () => import('../node/observation/observation-journal.ts'),
    );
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
    const { createVerifiedReleaseReceiptReader } = await loadOnDemand(
      () => import('../release/verified-release-receipt.ts'),
    );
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
    const { createReleaseLogArtifactReader } = await loadOnDemand(
      () => import('../release/log-artifact.ts'),
    );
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
    const { appendObservationEvent } = await loadOnDemand(
      () => import('../node/observation/observation-journal.ts'),
    );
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
    const [{ recordOperatorOutcomes }, { nodeObservationStateRootOfThisMachine }] =
      await Promise.all([
        loadOnDemand(() => import('../node/observation/operator-outcome-record.ts')),
        loadOnDemand(() => import('./runner-node-context.ts')),
      ]);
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
    const { compactObservationJournal } = await loadOnDemand(
      () => import('../node/observation/observation-journal.ts'),
    );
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
    const { reconcileVerifiedReleaseEvents } = await loadOnDemand(
      () => import('../release/verified-release-event.ts'),
    );
    console.log(
      JSON.stringify(await reconcileVerifiedReleaseEvents(releaseRuntimeRoot(project))),
    );
  },
  cancel: async ({ project, args }) => {
    const sha = optionValue(args, '--sha');
    if (!sha) throw new Error('cancel --sha requires the active release SHA');
    const { requestReleaseCancellation } = await loadOnDemand(
      () => import('../engine/control.ts'),
    );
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
    const [
      { readReleaseArtifactManifest, releaseHeldByNode },
      { artifactFilesHeld },
      { staticServingOf },
    ] = await Promise.all([
      loadOnDemand(() => import('../engine/release-artifact.ts')),
      loadOnDemand(() => import('../artifact/hermetic-artifact.ts')),
      loadOnDemand(() => import('../contract/static-site.ts')),
    ]);
    const manifest = await readReleaseArtifactManifest(artifactRoot);
    /* A plan this node sealed the commit's release for differently is refused before any byte travels. */
    const planFile = optionValue(args, '--plan-file');
    if (planFile) {
      const [{ assertSealedPlanFits }, { ServingCompositionRefusal }] = await Promise.all(
        [
          loadOnDemand(() => import('../engine/sealed-plan-admission.ts')),
          loadOnDemand(() => import('../plan/serving-composition-refusal.ts')),
        ],
      );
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
    let served: unknown = null;
    if (siteDomains.length > 0 && serving !== null) {
      const [{ servedSitePages }, { installedEffectiveConfig }] = await Promise.all([
        loadOnDemand(() => import('../static-site/site-addresses.ts')),
        loadOnDemand(() => import('../engine/stages/activation-route-surface.ts')),
      ]);
      served = await servedSitePages({
        runtimeRoot: releaseRuntimeRoot(project),
        domains: siteDomains,
        rules: serving,
        effectiveConfig: installedEffectiveConfig,
      });
    }
    console.log(
      JSON.stringify({
        schema: 'artifact-held/v2',
        release: heldRoot === null ? null : path.basename(heldRoot),
        held: await artifactFilesHeld(heldRoot, manifest),
        served,
      }),
    );
  },
  /* Whether this node is ready for the first release of a site; changes nothing. */
  'site-readiness': async ({ project, args }) => {
    const domains = optionValues(args, '--domain');
    if (domains.length === 0)
      throw new Error('site-readiness --domain requires the names of the site');
    const { inspectStaticSiteHost } = await loadOnDemand(
      () => import('../static-site/static-site-host-readiness.ts'),
    );
    console.log(JSON.stringify(await inspectStaticSiteHost({ project, domains })));
  },
  /* The names of a site on this node with a certificate; takes the locks of nginx and of the profile itself. */
  'site-address': async ({ project, args, capabilities }) => {
    const domains = optionValues(args, '--domain');
    if (domains.length === 0)
      throw new Error('site-address --domain requires the names of the site');
    const { targetRoot } = capabilities;
    const { issueSiteAddressHere } = await loadOnDemand(
      () => import('../node/address/this-node.ts'),
    );
    console.log(
      JSON.stringify(
        await issueSiteAddressHere({
          project,
          domains,
          ...(targetRoot === undefined ? {} : { targetRoot }),
        }),
      ),
    );
  },
  /* The private file of the deployment, from one staged beside the runner; prints names, no value. */
  'install-environment': async ({ project, args }) => {
    const file = optionValue(args, '--file');
    const { installEnvironmentFile } = await loadOnDemand(
      () => import('../cli/env-file.ts'),
    );
    console.log(
      JSON.stringify(await installEnvironmentFile(project.environmentFile, file ?? null)),
    );
  },
  /*
   * Idempotent first-host provisioning: bare repository, runtime/state roots and empty product registry.
   * Lives in `INSPECTION_COMMANDS` so `runner.ts` resolves the node-assigned runtime root; callers must
   * hold the deployment lock (e.g. `runServingRunner({ lock: true })`) so it cannot race a release.
   */
  'prepare-first-host': async ({ project }) => {
    const { prepareFirstHostNode } = await loadOnDemand(
      () => import('../node/first-host-prepare.ts'),
    );
    console.log(JSON.stringify(await prepareFirstHostNode({ project })));
  },
  'control-status': async ({ project }) => {
    const { readReleaseControlStatus } = await loadOnDemand(
      () => import('../engine/control.ts'),
    );
    console.log(
      JSON.stringify(await readReleaseControlStatus(releaseRuntimeRoot(project))),
    );
  },
};
