import path from 'node:path';
import { z } from 'zod';
import metadata from '../packages/sdk/package.json';
import { ReleaseVersionSchema } from '../packages/sdk/src/release-version.ts';
import { runReleaseSmoke } from './release-smoke.ts';

/**
 * The packaged consumer runs on the selected application StitchKit. DevKit keeps its
 * independently qualified pin; install, update and structural integration are always tested.
 *
 * `bun scripts/stitchkit-latest-lane.ts [version]` — with no version, the registry's `latest`.
 */
const LatestSchema = z.object({ version: ReleaseVersionSchema });

async function latestStitchkit(): Promise<string> {
  const response = await fetch('https://registry.npmjs.org/stitchkit/latest', {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(
      `stitchkit-latest-unreadable: the registry answered ${response.status}`,
    );
  return LatestSchema.parse(await response.json()).version;
}

/** The lane's verdict for one StitchKit version: the line it prints, and whether it is green. */
export async function runStitchkitLatestLane(input: {
  root: string;
  version: string;
  smoke?: typeof runReleaseSmoke;
}): Promise<{ ok: boolean; line: string }> {
  try {
    await (input.smoke ?? runReleaseSmoke)(input.root, {
      stitchkit: input.version,
      suiteUpdate: true,
    });
  } catch (error) {
    return {
      ok: false,
      line: `✗ application StitchKit ${input.version}, DevKit StitchKit ${metadata.dependencies.stitchkit}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return {
    ok: true,
    line: `✓ application StitchKit ${input.version}, DevKit StitchKit ${metadata.dependencies.stitchkit}: packaged consumer and update verified independently`,
  };
}

if (import.meta.main) {
  const verdict = await runStitchkitLatestLane({
    root: path.resolve(import.meta.dir, '..'),
    version: Bun.argv[2] ?? (await latestStitchkit()),
  });
  if (!verdict.ok) {
    console.error(verdict.line);
    process.exit(1);
  }
  console.log(verdict.line);
}
