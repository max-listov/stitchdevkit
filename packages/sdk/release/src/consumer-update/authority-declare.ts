import path from 'node:path';
import { underNodeRoot } from '../../../src/node-target-root.ts';
import type { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import type { HostAppsProfile } from '../host-apps/profile.ts';
import { publishConsumerUpdateAuthorityDeclaration } from './authority-declaration.ts';
import { consumerUpdateAuthorityDeclarationFileIn } from './authority-descriptor.ts';
import { CONSUMER_UPDATE_AUTHORITY_SERVICE } from './authority-policy.ts';

export async function declareConsumerUpdateAuthority(input: {
  profile: HostAppsProfile;
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  targetRoot: string;
  check: boolean;
}) {
  const issuer = input.profile.consumerUpdateIssuer;
  if (!issuer)
    return {
      schema: 'node-service-declaration/v1',
      status: 'not-declared',
      detail:
        'this native node profile declares no consumerUpdateIssuer, so it publishes no issuer service',
    };
  if (input.check)
    return {
      schema: 'node-service-declaration/v1',
      status: 'would-publish',
      service: CONSUMER_UPDATE_AUTHORITY_SERVICE,
      path: consumerUpdateAuthorityDeclarationFileIn(input.paths.serviceRoot),
      nodeConfigFile: underNodeRoot(
        path.resolve(input.targetRoot),
        issuer.wireNodeConfig,
      ),
      callers: issuer.callers.length,
    };
  return {
    schema: 'node-service-declaration/v1',
    status: 'published',
    ...(await publishConsumerUpdateAuthorityDeclaration({
      profile: issuer,
      serviceRoot: input.paths.serviceRoot,
      socketPath: input.paths.consumerUpdateAuthoritySocket,
      targetRoot: input.targetRoot,
    })),
  };
}
