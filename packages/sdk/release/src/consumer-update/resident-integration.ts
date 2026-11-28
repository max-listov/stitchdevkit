import { type HostAppsProfile, readHostAppsProfile } from '../host-apps/profile.ts';
import { CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR } from './authority-descriptor.ts';
import {
  CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH,
  CONSUMER_UPDATE_AUTHORITY_MAX_INGRESS_BYTES,
  CONSUMER_UPDATE_AUTHORITY_TIMEOUT_MS,
} from './authority-policy.ts';
import { consumerUpdateAuthorityService } from './authority-service.ts';

/** Issuance owns a declared socket within the existing resident's lifetime. */
export function consumerUpdateResidentIntegration(input: {
  profile: HostAppsProfile | null;
  profileFile?: string;
  authority?: Parameters<typeof consumerUpdateAuthorityService>[0];
}) {
  const authority =
    input.authority ??
    (input.profile?.consumerUpdateIssuer
      ? {
          profile: async () =>
            (await readHostAppsProfile({ profileFile: input.profileFile }))
              .consumerUpdateIssuer ?? null,
        }
      : null);
  return {
    service: authority ? consumerUpdateAuthorityService(authority) : null,
    ingress: authority
      ? {
          path: CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH,
          maxBytes: CONSUMER_UPDATE_AUTHORITY_MAX_INGRESS_BYTES,
          timeoutMs: CONSUMER_UPDATE_AUTHORITY_TIMEOUT_MS,
          descriptor: CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR,
        }
      : null,
  };
}
