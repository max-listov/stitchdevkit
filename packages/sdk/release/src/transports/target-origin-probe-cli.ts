import {
  ConsumerArchiveRequirementSchema,
  readConsumerArchiveFromOrigin,
} from '../../../src/consumer-archive-origin.ts';
import { TargetOriginProbeSchema } from './target-origin-probe-contract.ts';

const [version, recordDigest, archiveName] = Bun.argv.slice(2);
try {
  const requirement = ConsumerArchiveRequirementSchema.parse({
    version,
    recordDigest,
    archiveName,
  });
  await readConsumerArchiveFromOrigin(requirement);
  console.log(JSON.stringify(TargetOriginProbeSchema.parse({ status: 'available' })));
} catch (error) {
  console.log(
    JSON.stringify(
      TargetOriginProbeSchema.parse({
        status: 'refused',
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
      }),
    ),
  );
}
