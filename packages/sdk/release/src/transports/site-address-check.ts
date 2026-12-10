import path from 'node:path';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { staticServingOf } from '../contract/static-site.ts';
import { RELEASE_PASSPORT_FILE } from '../release/passport-read.ts';
import { declaredSiteDomains } from '../static-site/static-site-first-host.ts';
import type { SiteAddressCheck } from './artifact-delivery.ts';

/**
 * The comparison a site's delivery makes, from its deploy configuration: the names its passport
 * places it on, how its candidate serves its files and what its declaration retires. `undefined`
 * for anything that is not a site. A site its passport places on no name for its environment is
 * refused by that cause: the node could not be asked which pages it serves under the site's names.
 */
export function siteAddressCheckOf(
  config: ReleaseDeployConfig<RepositoryReleaseProject>,
  oneShotRetiredAddresses: readonly string[] = [],
): SiteAddressCheck | undefined {
  const serving = staticServingOf(config.project);
  if (!config.siteAddresses || serving === null) return undefined;
  const domains = declaredSiteDomains(config);
  if (domains.length === 0)
    throw new Error(
      `site-addresses-domain-undeclared: ${path.join(config.projectRoot, RELEASE_PASSPORT_FILE)} places the site's static target on no domain for its environment, so the node cannot be asked which pages it serves under the site's names`,
    );
  const retiredAddresses =
    oneShotRetiredAddresses.length === 0
      ? config.siteAddresses.retiredAddresses
      : [
          ...new Set([
            ...config.siteAddresses.retiredAddresses,
            ...oneShotRetiredAddresses,
          ]),
        ].sort();
  return { domains, serving, retiredAddresses };
}
