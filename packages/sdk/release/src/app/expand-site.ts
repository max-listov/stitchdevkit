import { CONSUMER_GATE_DECLARATION_PATH } from '../../../src/accountability/schemas.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import {
  filterCanonicalPlacements,
  RELEASE_PASSPORT_FILE,
} from '../release/passport-read.ts';
import {
  defineStaticSiteRelease,
  type StaticSiteRelease,
} from '../static-site/static-site-release.ts';
import { resolveAppForEnvironment } from './app-environments.ts';
import { isStaticSite } from './app-schemas.ts';
import { siteServing } from './app-static-sites.ts';
import { type AppTree, liveAppTree } from './app-tree.ts';
import { appIsVersioned } from './app-version.ts';
import {
  readAppManifest,
  readOptionalAppPassportPlacements,
  requireAppScript,
  transitiveWorkspaceInputs,
} from './app-workspace.ts';
import type { AppDeclaration } from './define-app.ts';
import type { ExpandAppOptions } from './expand-app.ts';
import { declaredInstallCommand, sharedProjectInput } from './expand-app-project.ts';
import { DEFAULT_ROUTE_LOGGING } from './expand-app-traffic.ts';

/** Whether the node runs no process for the application: every role of it is a site of files. */
export function isSiteOnly(app: AppDeclaration): boolean {
  return Object.values(app.roles).every(isStaticSite);
}

/** What a declaration may say and a release without a process, a database or a secret has no use for. */
const NEEDS_A_PROCESS = [
  'parts',
  'runtime',
  'budget',
  'stateExporter',
  'shutdown',
  'releaseTransition',
  'processActivation',
  'availabilityMeasurement',
  'migrate',
  'generate',
  'gates',
  'errors',
  'readiness',
  'content',
  'restorePoint',
  'preflight',
  'caches',
  'resourceLimits',
  'universalProbes',
] as const satisfies readonly (keyof AppDeclaration)[];

function refuseUnusedFields(app: AppDeclaration): void {
  const named: string[] = NEEDS_A_PROCESS.filter((field) => app[field] !== undefined);
  if ((app.env?.secret.length ?? 0) > 0) named.push('env.secret');
  if (named.length > 0)
    throw new ReleaseRefusal(
      'app-site-field-unused',
      `application ${app.id} is a site of files alone, and ${named.join(', ')} would change nothing in its release. Delete the field, or declare the release with defineStaticSiteRelease`,
    );
}

/** The gates of the repository: the declaration it keeps, or the default ones of its scripts. */
async function siteGate(tree: AppTree, scripts: Readonly<Record<string, string>>) {
  const declared = await tree.text(CONSUMER_GATE_DECLARATION_PATH);
  if (declared !== null) {
    const gate: unknown = JSON.parse(declared);
    return gate;
  }
  const text = await tree.text(RELEASE_PASSPORT_FILE);
  const passport: unknown = text === null ? undefined : JSON.parse(text);
  return {
    packageScripts: { ...scripts },
    ...(passport !== undefined ? { passport } : {}),
  };
}

/**
 * The release a declaration of one site stands for (`defineStaticSiteRelease`): its files are built
 * on the release machine, delivered and switched to, and no process of it runs on the node.
 */
export async function expandSite(
  declaredApp: AppDeclaration,
  projectRoot: string,
  options: ExpandAppOptions = {},
): Promise<StaticSiteRelease> {
  const { app, environment, targets } = resolveAppForEnvironment(
    declaredApp,
    options.environment,
  );
  refuseUnusedFields(app);
  const sites = Object.entries(app.roles);
  const [entry] = sites;
  if (entry === undefined || sites.length > 1 || !isStaticSite(entry[1]))
    throw new ReleaseRefusal(
      'app-sites-need-an-application-each',
      `application ${app.id} is ${sites.length} sites and no process (${sites.map(([id]) => id).join(', ')}); a release returns one site to its previous files, so declare an application for each`,
    );
  const [id, role] = entry;
  const tree = options.tree ?? liveAppTree(projectRoot);
  const [root, manifest, passport] = await Promise.all([
    readAppManifest(tree, '.'),
    readAppManifest(tree, role.dir),
    readOptionalAppPassportPlacements(tree),
  ]);
  const build = requireAppScript(
    manifest,
    'build',
    role.dir,
    `the site is the ${role.output} directory it leaves. A site of plain HTML is built by "bun build ./index.html --outdir ${role.output}"`,
  );
  const placed = filterCanonicalPlacements(
    passport.placements.filter(
      (placement) => placement.environment === environment && placement.target === id,
    ),
  ).map(({ domain }) => domain);
  const [domain] = [...new Set(placed)].sort();
  if (domain === undefined || role.routes === false || app.routing === 'external')
    throw new ReleaseRefusal(
      'app-site-unplaced',
      `site ${id} has no address in ${environment} the release could ask it at. Name its domain in ${RELEASE_PASSPORT_FILE} (domain.sites, target "${id}") and leave its route to the node${passport.unreadable ? `. The passport gave no names: ${passport.unreadable}` : ''}`,
    );
  const own =
    role.dir === '.'
      ? ['**']
      : [
          `${role.dir}/**`,
          ...(await transitiveWorkspaceInputs({
            tree,
            root,
            roleDir: role.dir,
            roleManifest: manifest,
          })),
          'package.json',
          'bun.lock',
        ];
  const route = role.routes?.[0];
  const install = declaredInstallCommand(app, root);
  return defineStaticSiteRelease({
    site: {
      id: app.id,
      target: id,
      packageRoot: role.dir,
      inputs: [...new Set([...own, ...(role.inputs ?? [])])],
      scripts: { build },
      gate: await siteGate(tree, root.scripts ?? {}),
      serving: siteServing(role),
      route: {
        id: route?.id ?? id,
        ...(route?.exposure !== undefined ? { exposure: route.exposure } : {}),
        logging: route?.logging ?? DEFAULT_ROUTE_LOGGING,
        ...(role.tls !== undefined ? { tls: role.tls } : {}),
      },
      verification: { domain, pages: ['/'] },
    },
    project: {
      ...sharedProjectInput({
        app,
        environment,
        targets,
        shippingPaths: app.ship ?? (await tree.shippingPaths()),
        versioned: await appIsVersioned(app, { tree, root }),
      }),
      ...(app.state !== undefined ? { stateDirectories: [...app.state] } : {}),
      ...(install !== undefined ? { commands: { install } } : {}),
    },
    observation: { deploymentId: 'primary', environment },
    ...(app.probes !== undefined ? { probes: app.probes } : {}),
  });
}
