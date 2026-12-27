import { lookup } from 'node:dns/promises';
import path from 'node:path';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseProject } from '../../contract/project.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { deploymentIdentityOf } from '../../release/project-node-binding.ts';
import {
  createDefaultNginxFragmentDriver,
  withNodeRouteReloadLock,
} from '../route/driver.ts';
import { nodeRouteOwnership } from '../route/plan.ts';
import { readNodeRouteRegistry } from '../route/registry.ts';
import { certificateCovers, createOpensslCertificateReader } from '../route/route-tls.ts';
import { readNodeSettings } from '../settings/node-settings.ts';
import { removeCertificate, requestCertificate } from './certbot.ts';
import type { ReadPage } from './challenge-server.ts';
import { withdrawDomainGrants, writeDomainGrant } from './domain-grant.ts';
import { issueSiteAddress, type SiteAddressResult } from './issue-address.ts';
import { publicAddresses } from './public-addresses.ts';

const NAME_TIMEOUT_MS = 10_000;

async function resolves(domain: string): Promise<boolean> {
  try {
    await lookup(domain);
    return true;
  } catch {
    // tolerates: a name without a record is an answer here, and the caller says which name it is.
    return false;
  }
}

/** A page as it is, without following it elsewhere: a redirect is the answer of another server. */
const readPage: ReadPage = async (url) => {
  const answer = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(NAME_TIMEOUT_MS),
  });
  return { status: answer.status, text: await answer.text() };
};

/** Give a deployment of this node its names on the internet, with a certificate the node renews. */
export async function issueSiteAddressHere(input: {
  readonly project: ReleaseProject;
  readonly domains: readonly string[];
  readonly targetRoot?: string;
}): Promise<SiteAddressResult> {
  const { profileFile } = hostAppsPlatformPaths(
    input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot },
  );
  const profile = await readHostAppsProfile({ profileFile });
  const identity = deploymentIdentityOf(input.project);
  const ownership = nodeRouteOwnership(profile);
  const zones = readNodeSettings(
    path.dirname(profileFile),
    (settings) => settings['site-zones'],
  );
  const { stateRoot } = profile;
  const bindAddress = ownership.exposureAddresses.public;
  const nginx = profile.routes?.executable ?? 'nginx';
  const answer = await issueSiteAddress({
    identity,
    domains: input.domains,
    node: {
      ownership,
      driver: createDefaultNginxFragmentDriver(nginx),
      lock: (action) => withNodeRouteReloadLock(stateRoot, action),
      stateRoot,
      profileFile,
      zones,
      publicAddresses: bindAddress === undefined ? [] : publicAddresses(bindAddress),
      read: readPage,
      resolves,
      certificates: {
        ...createOpensslCertificateReader(),
        covers: certificateCovers,
      },
      issue: (request) => requestCertificate({ ...request, nginx }),
      grant: () =>
        writeDomainGrant({
          identity,
          domains: input.domains,
          profileFile,
          stateRoot,
          zones,
        }),
    },
  });
  if (answer.status !== 'ready') return answer;
  /* The names it left go once no release serves them: until the next one, the running site has its old ones. */
  const { routes } = await readNodeRouteRegistry(stateRoot);
  await withdrawDomainGrants({
    identity,
    profileFile,
    stateRoot,
    keep: [
      input.domains,
      ...routes
        .filter((route) => canonicalJson(route.identity) === canonicalJson(identity))
        .map((route) => route.domains),
    ],
    removeCertificate,
  });
  return answer;
}
