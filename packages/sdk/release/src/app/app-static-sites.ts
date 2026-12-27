import path from 'node:path';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import type { StaticServing } from '../contract/static-site-contract.ts';
import type { AppPart } from './app-capabilities.ts';
import { type AppProcessRole, isStaticSite, type StaticSiteRole } from './app-schemas.ts';
import type { AppDeclaration } from './define-app.ts';

/** An application whose every role is a process; its sites are parts the node serves. */
export type LoweredApp = Omit<AppDeclaration, 'roles'> & {
  readonly roles: Readonly<Record<string, AppProcessRole>>;
};

/** How the node serves what the build of a site leaves. */
export function siteServing(role: StaticSiteRole): StaticServing {
  return {
    root: path.posix.join(role.dir, role.output),
    cleanUrls: role.cleanUrls,
    immutablePrefixes: role.immutablePrefixes,
    ...(role.notFoundPage !== undefined ? { notFoundPage: role.notFoundPage } : {}),
  };
}

function sitePart(role: StaticSiteRole): AppPart {
  const serving = siteServing(role);
  return {
    dir: role.dir,
    outputs: [serving.root],
    serving,
    ...(role.inputs !== undefined ? { inputs: role.inputs } : {}),
    ...(role.routes !== undefined ? { routes: role.routes } : {}),
    ...(role.tls !== undefined ? { tls: role.tls } : {}),
    ...(role.componentProbes !== undefined
      ? { componentProbes: role.componentProbes }
      : {}),
    ...(role.resourceLimits !== undefined ? { resourceLimits: role.resourceLimits } : {}),
  };
}

/**
 * The application with each of its sites as a part the node serves: a release has one way to
 * publish files, and a site beside a server takes it. An application of sites alone has no process
 * and is released as a site (`expandSite`), so what is left here always has a role.
 */
export function withSitesAsParts(app: AppDeclaration): LoweredApp {
  const roles: Record<string, AppProcessRole> = {};
  const parts: Record<string, AppPart> = { ...app.parts };
  const taken = new Map<string, string>();
  for (const [id, role] of Object.entries(app.roles))
    if (!isStaticSite(role)) {
      roles[id] = role;
      taken.set(path.posix.normalize(role.dir), id);
    }
  for (const [id, role] of Object.entries(app.roles)) {
    if (!isStaticSite(role)) continue;
    if (parts[id] !== undefined)
      throw new ReleaseRefusal(
        'app-site-id-taken',
        `site ${id} is also the name of a part; rename one of them`,
      );
    const dir = path.posix.normalize(role.dir);
    const owner = dir === '.' ? 'the application itself' : taken.get(dir);
    if (owner !== undefined)
      throw new ReleaseRefusal(
        'app-site-needs-its-package',
        `site ${id} is built from ${dir}, the package of ${owner}, so its files cannot be built and released apart from it. Put the site in a directory with a package.json of its own and name it in dir`,
      );
    parts[id] = sitePart(role);
  }
  return {
    ...app,
    roles,
    ...(Object.keys(parts).length > 0 ? { parts } : {}),
  };
}
