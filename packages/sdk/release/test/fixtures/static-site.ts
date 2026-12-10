import path from 'node:path';
import type { z } from 'zod';
import { createStaticSupervisor } from '../../src/adapters/static.ts';
import { computeArtifactIdentity } from '../../src/artifact/hermetic-artifact.ts';
import type { ReleaseProbe } from '../../src/contract/adapters.ts';
import type { DeploymentRouteRoleSchema } from '../../src/contract/routing.ts';
import type { StaticServingSchema } from '../../src/contract/static-site-contract.ts';
import { resolveBuildInputFingerprints } from '../../src/engine/build-inputs.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../../src/engine/options-schema.ts';
import { packReleaseArtifact } from '../../src/engine/release-artifact.ts';
import { prepareRelease } from '../../src/engine/stages/prepare.ts';
import { ComponentReleasePlanSchema } from '../../src/plan/component-plan-contract.ts';
import { computeReleaseIdentity } from '../../src/release/identity.ts';
import {
  createReleaseFixture,
  executedGatesFor,
  fixtureReleasePlan,
} from '../project-fixture.ts';
import { boundReleaseProject } from './bound-release-project.ts';

/** The plan of a release whose only output is the site: no process and no database. */
export const staticSitePlan = ComponentReleasePlanSchema.parse({
  ...fixtureReleasePlan,
  outputs: ['site'],
  processes: [],
  processOutputs: {},
  databaseImpact: false,
});

/** How the fixture site is served: every property a declaration can state. */
export const STATIC_SITE_SERVING = {
  root: 'site',
  cleanUrls: true,
  immutablePrefixes: ['/_assets/'],
  notFoundPage: '404.html',
};

/**
 * The release fixture as a site of files: the static supervisor, no process, one `static`
 * target and, when asked, a route to it. The build of the fixture writes the site
 * (`site/index.html`, `site/about.html`, `site/404.html`, `site/_assets/app.3f9a.js`).
 */
export async function staticSiteFixture(
  input: {
    sites?: readonly unknown[];
    routes?: readonly z.input<typeof DeploymentRouteRoleSchema>[];
    probes?: ReleaseProbe[];
    retainedReleases?: number;
    /** In place of the fixture's own serving. */
    serving?: z.input<typeof StaticServingSchema>;
  } = {},
) {
  const fixture = await createReleaseFixture({
    /* A site of files is placed on a name and listens on no port, and its passport says so. */
    ...(input.sites
      ? {
          sites: input.sites,
          placement: { ports: { notApplicable: 'the site is files the node serves' } },
        }
      : {}),
    ...(input.retainedReleases ? { retainedReleases: input.retainedReleases } : {}),
  });
  const project = boundReleaseProject({
    ...fixture.project,
    /* The node's web server serves the release: it reads past the deployment's barrier. */
    processSupervisor: createStaticSupervisor(),
    processes: [],
    /* A site of files has no database; the fixture it is made from has one. */
    database: undefined,
    probes: input.probes ?? [],
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'static',
          id: 'site',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: (input.probes ?? []).map((probe) => probe.id),
          serving: input.serving ?? STATIC_SITE_SERVING,
        },
      ],
      routes: [...(input.routes ?? [])],
    },
  });
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project,
    processMode: 'supervisor',
    plan: { ...staticSitePlan, probes: (input.probes ?? []).map((probe) => probe.id) },
  });
  return { fixture, project, options };
}

/**
 * The site as a producer delivers it: built on a second fixture and packed at `artifactRoot` under
 * the identity the receiver computes for its own commit.
 */
export async function staticSiteArtifactFor(
  receiver: ReleaseOptions,
  artifactRoot: string,
): Promise<string> {
  const builder = await staticSiteFixture();
  await prepareRelease(builder.options);
  const builtRoot = createReleaseLayout(builder.options).releaseRoot;
  const parsed = ReleaseOptionsSchema.parse(receiver);
  await packReleaseArtifact({
    identity: computeArtifactIdentity({
      release: computeReleaseIdentity({
        sha: parsed.sha,
        buildInputFingerprints: await resolveBuildInputFingerprints(parsed, {
          allowPendingContent: true,
        }),
      }),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    }),
    artifactRoot,
    gates: await executedGatesFor({
      project: builder.options.project,
      releaseRoot: builtRoot,
      plan: staticSitePlan,
    }),
  });
  return path.resolve(artifactRoot);
}
