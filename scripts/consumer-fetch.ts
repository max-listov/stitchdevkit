import { readFile } from 'node:fs/promises';
import { fetchSuite } from '../packages/sdk/src/consumer-update/fetch.ts';
import { releaseOriginSidecarPath } from '../packages/sdk/src/suite.ts';

/*
 * Fetching stays a separate command from updating: the update transaction rolls
 * back byte for byte, and a read of the origin inside it would add failures
 * rollback cannot undo. Separating them also verifies the bytes before anything
 * installs them. A suite comes only from a signed origin.
 */
function usage(): never {
  throw new Error(
    'Usage: bun run consumer:fetch <tag> --origin <dir> --trust-key <pem> [--digest <sha256>] [--dir <staging>]',
  );
}

const args = Bun.argv.slice(2);
const tag = args[0];
if (!tag || tag.startsWith('--')) usage();
let staging: string | undefined;
let originRoot: string | undefined;
let trustKeyPath: string | undefined;
let expectedSuiteDigest: string | undefined;
for (let index = 1; index < args.length; index += 1) {
  const argument = args[index];
  const value = args[index + 1];
  if (!value || value.startsWith('--')) usage();
  if (argument === '--dir' && staging === undefined) staging = value;
  else if (argument === '--origin' && originRoot === undefined) originRoot = value;
  else if (argument === '--trust-key' && trustKeyPath === undefined) trustKeyPath = value;
  else if (argument === '--digest' && expectedSuiteDigest === undefined)
    expectedSuiteDigest = value;
  else usage();
  index += 1;
}
if (!originRoot || !trustKeyPath) usage();
const publicKeyPem = await readFile(trustKeyPath, 'utf8');

const fetched = await fetchSuite({
  tag,
  /* The second half of this flow reads the provenance from beside the suite. */
  recordOrigin: true,
  ...(staging ? { staging } : {}),
  originRoot,
  publicKeyPem,
  ...(expectedSuiteDigest ? { expectedSuiteDigest } : {}),
});
console.log(
  JSON.stringify(
    {
      suiteFetch: {
        tag: fetched.tag,
        version: fetched.suite.version,
        sourceSha: fetched.suite.sourceSha,
        suiteDigest: fetched.suite.suiteDigest,
        manifest: fetched.manifestPath,
        origin: fetched.origin,
        /* Where the update command reads the provenance this fetch verified. */
        originEvidence: releaseOriginSidecarPath(fetched.manifestPath),
        nextCommand: `bun run consumer:update <consumer-root> --suite ${fetched.manifestPath} --dry-run`,
      },
    },
    null,
    2,
  ),
);
console.log(`✓ ${fetched.tag} verified in staging; nothing in any consumer was touched`);
