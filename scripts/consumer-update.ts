import path from 'node:path';
import { formatConsumerUpdateOutcome } from '../packages/sdk/src/consumer-update/report.ts';
import {
  consumerUpdateResult,
  writtenLockfiles,
} from '../packages/sdk/src/consumer-update/schemas.ts';
import { planConsumerUpdate } from '../packages/sdk/src/consumer-update/update.ts';
import { readTextOrNull } from '../packages/sdk/src/fs-presence.ts';
import {
  type ReleaseOriginEvidence,
  ReleaseOriginEvidenceSchema,
} from '../packages/sdk/src/release-origin-contract.ts';
import { releaseOriginSidecarPath } from '../packages/sdk/src/suite.ts';

/*
 * Maintainer preview for exact suite bytes already on disk. Consumer apply is
 * supervised by the independently installed `devkit consumer-update` controller.
 */
function usage(): never {
  throw new Error(
    'Usage: bun run consumer:update <consumer-root> --suite <manifest> --dry-run [--without-origin] [--json]',
  );
}

const args = Bun.argv.slice(2);
const consumerRoot = args[0];
if (!consumerRoot) usage();
let suiteManifest: string | undefined;
let dryRun = false;
let json = false;
let withoutOrigin = false;
for (let index = 1; index < args.length; index += 1) {
  const argument = args[index];
  if (argument === '--dry-run' && !dryRun) {
    dryRun = true;
    continue;
  }
  if (argument === '--json' && !json) {
    json = true;
    continue;
  }
  if (argument === '--without-origin' && !withoutOrigin) {
    withoutOrigin = true;
    continue;
  }
  if (argument === '--suite' && suiteManifest === undefined) {
    const value = args[index + 1];
    if (!value || value.startsWith('--')) usage();
    suiteManifest = value;
    index += 1;
    continue;
  }
  usage();
}
if (!suiteManifest) usage();
if (!dryRun)
  throw new Error(
    'Consumer apply requires the installed owning command: devkit consumer-update <consumer-root> --issuer <wire-node-id> (the Wire node id of the issuer, as the stitchwire nodes command lists it). This maintainer command previews exact local suite bytes with --dry-run.',
  );

/**
 * The provenance the fetch verified, taken from beside the suite it verified.
 *
 * This command and `consumer:fetch` are two halves of one maintainer-side
 * update, and the evidence used to exist only in the first half's memory: the
 * fetch checked the signature and the digest, printed the whole identity, and
 * the update then wrote a receipt saying `releaseOrigin: null`. Both commands
 * reported success, so the omission was visible only by comparing two
 * consumers' receipts — and this path is the only one open to a consumer whose
 * installed updater predates signed-origin support, which is to say the one
 * furthest behind loses the record of which key its bytes came under.
 *
 * A silent `null` is indistinguishable from "nobody checked", so it is no
 * longer reachable by accident. Either the sidecar is there and is recorded, or
 * the operator says `--without-origin` and the receipt records none because
 * that was stated.
 */
async function fetchedOrigin(
  manifestPath: string,
): Promise<ReleaseOriginEvidence | null> {
  const sidecar = releaseOriginSidecarPath(path.resolve(manifestPath));
  const raw = await readTextOrNull(sidecar);
  if (raw === null) {
    if (withoutOrigin) return null;
    throw new Error(
      `consumer-update-origin-unknown: no verified provenance beside ${manifestPath} (expected ${sidecar}). ` +
        'Fetch the suite with `bun run consumer:fetch <tag> --origin ... --trust-key ...`, which leaves it there, ' +
        'or pass --without-origin to record a receipt that states no origin was verified.',
    );
  }
  return ReleaseOriginEvidenceSchema.parse(JSON.parse(raw));
}

const releaseOrigin = await fetchedOrigin(suiteManifest);

const { plan, staleReferences, digestScan } = await planConsumerUpdate({
  consumerRoot: path.resolve(consumerRoot),
  suiteManifestPath: suiteManifest,
  releaseOrigin,
});
const result = consumerUpdateResult(
  plan,
  'dry-run',
  staleReferences,
  digestScan,
  await writtenLockfiles(plan),
);

if (json) console.log(JSON.stringify(result, null, 2));
else console.log(formatConsumerUpdateOutcome(result));
