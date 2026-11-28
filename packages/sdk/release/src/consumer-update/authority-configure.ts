import { stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { HostAppsProfileSchema, readHostAppsProfile } from '../host-apps/profile.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { NodeUpdateAbsolutePathSchema } from '../node/update/contract.ts';
import { publishConsumerUpdateAuthorityDeclaration } from './authority-declaration.ts';
import {
  type ConsumerUpdateIssuerProfile,
  ConsumerUpdateIssuerProfileSchema,
} from './issuer-contract.ts';

export const ConsumerUpdateIssuerConfigureInputSchema = z.strictObject({
  'private-key': NodeUpdateAbsolutePathSchema.optional(),
  'public-key': NodeUpdateAbsolutePathSchema.optional(),
  'origin-root': NodeUpdateAbsolutePathSchema.optional(),
  'wire-socket': NodeUpdateAbsolutePathSchema.optional(),
  'wire-node-config': NodeUpdateAbsolutePathSchema.optional(),
  'state-root': NodeUpdateAbsolutePathSchema.optional(),
  callers: z.string().min(1).max(2048).optional(),
});
export const ConsumerUpdateIssuerConfigureResultSchema = z.strictObject({
  schema: z.literal('consumer-update-issuer-configuration/v1'),
  status: z.enum(['configured', 'declared', 'unconfigured']),
  profile: ConsumerUpdateIssuerProfileSchema.nullable(),
  declaration: z
    .strictObject({
      service: z.string(),
      path: z.string(),
      sha256: z.string(),
      callers: z.number().int(),
      listing: z.enum(['listed', 'already-listed']),
      nodeConfigFile: z.string(),
    })
    .nullable(),
});

export function consumerUpdateIssuerProfileFromOptions(
  options: z.infer<typeof ConsumerUpdateIssuerConfigureInputSchema>,
): ConsumerUpdateIssuerProfile | undefined {
  if (Object.values(options).every((value) => value === undefined)) return undefined;
  return ConsumerUpdateIssuerProfileSchema.parse({
    schema: 'consumer-update-issuer-profile/v1',
    privateKeyPath: options['private-key'],
    publicKeyPath: options['public-key'],
    originRoot: options['origin-root'],
    wireSocketPath: options['wire-socket'],
    wireNodeConfig: options['wire-node-config'],
    stateRoot: options['state-root'],
    callers: options.callers?.split(',').map((value) => value.trim()),
  });
}

export async function configureConsumerUpdateIssuer(input: {
  issuer?: ConsumerUpdateIssuerProfile;
  platform?: NodeJS.Platform;
  targetRoot?: string;
  homeDirectory?: string;
}) {
  const paths = hostAppsPlatformPaths(input);
  if (!input.issuer) {
    const profile = await readHostAppsProfile({ profileFile: paths.profileFile });
    return ConsumerUpdateIssuerConfigureResultSchema.parse({
      schema: 'consumer-update-issuer-configuration/v1',
      status: profile.consumerUpdateIssuer ? 'declared' : 'unconfigured',
      profile: profile.consumerUpdateIssuer ?? null,
      declaration: null,
    });
  }
  const issuer = ConsumerUpdateIssuerProfileSchema.parse(input.issuer);
  return withNodeStateLock(
    { stateRoot: paths.stateRoot, name: 'consumer-update-issuer' },
    async () => {
      const current = await readHostAppsProfile({ profileFile: paths.profileFile });
      const profile = HostAppsProfileSchema.parse({
        ...current,
        consumerUpdateIssuer: issuer,
      });
      const attributes = await stat(paths.profileFile);
      const declaration = await publishConsumerUpdateAuthorityDeclaration({
        profile: issuer,
        serviceRoot: paths.serviceRoot,
        socketPath: paths.consumerUpdateAuthoritySocket,
        ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
      });
      await writeFileAtomic(
        path.resolve(paths.profileFile),
        `${JSON.stringify(profile, null, 2)}\n`,
        { mode: attributes.mode & 0o777 },
      );
      return ConsumerUpdateIssuerConfigureResultSchema.parse({
        schema: 'consumer-update-issuer-configuration/v1',
        status: 'configured',
        profile: issuer,
        declaration,
      });
    },
  );
}
