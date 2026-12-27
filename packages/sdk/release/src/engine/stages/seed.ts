import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import { resolveReleaseCommand } from '../../contract/environment.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../command.ts';
import { operatorLine } from '../command-output.ts';
import { BootstrapSeedMarkerSchema } from '../evidence-schema.ts';
import { createReleaseLayout, getActiveReleaseSha, pathExists } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { runtimeEnvironmentFor } from '../release-binding.ts';

/**
 * Whether the product data this release needs is already there.
 *
 * The old answer was "is there an active release", which is a different
 * question — *has anything ever been deployed here* — and the two agree right
 * up to the moment they matter: a database recreated under a live release. Then
 * the engine sees a release, concludes the data is present, and activates a
 * candidate whose verification depends on data nobody put there.
 *
 * A consumer that declares the check gets it asked of the database. One that
 * does not keeps the previous rule exactly, because guessing what "seeded"
 * means for somebody else's product is not a thing this engine may do.
 */
async function productDataIsPresent(
  options: ReleaseOptions,
  layout: ReturnType<typeof createReleaseLayout>,
  environment: Readonly<Record<string, string>>,
): Promise<boolean> {
  const inspect = options.project.database?.inspectSeed;
  if (!inspect) {
    const activeSha = await getActiveReleaseSha(layout);
    if (!activeSha) return false;
    operatorLine(`✓ active release already exists (${activeSha}); initial seed skipped`);
    return true;
  }
  const state = await inspect({
    project: options.project,
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
    stateRoot: layout.stateRoot,
    environment,
  });
  if (state === 'present') {
    operatorLine('✓ the database reports the product data is present; seed skipped');
    return true;
  }
  operatorLine('→ the database reports no product data; seeding before activation');
  return false;
}

export async function seedInitialRelease(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<boolean> {
  if (options.plan?.databaseImpact === false) {
    operatorLine('→ initial seed skipped: sealed plan has no database mutation scope');
    return false;
  }
  if (!options.project.database?.seed) {
    operatorLine('→ initial seed skipped: not configured');
    return false;
  }
  const layout = createReleaseLayout(options);
  const environment = runtimeEnvironmentFor(options, privateEnvironment);
  if (await productDataIsPresent(options, layout, environment)) return false;
  /*
   * The marker stops a *retry* of this release's own seed, which is a different
   * question again: a run that already seeded must not seed twice. A consumer
   * that answers about the database is still asked this, because the marker
   * knows about an outcome the database cannot report — a seed that started and
   * whose result nobody observed.
   */
  if (await pathExists(layout.bootstrapSeedMarkerPath)) {
    const marker = BootstrapSeedMarkerSchema.parse(
      JSON.parse(await readFile(layout.bootstrapSeedMarkerPath, 'utf8')),
    );
    if (marker.sha !== options.sha) {
      throw new Error(
        `Bootstrap seed marker belongs to ${marker.sha}, requested ${options.sha}`,
      );
    }
    if (marker.status === 'running') {
      throw new Error(
        `Previous bootstrap seed outcome is unknown for ${marker.sha}; inspect database and runtime state before retrying`,
      );
    }
    operatorLine(`✓ initial seed already completed for ${marker.sha}; retry skipped`);
    return false;
  }
  const startedAt = new Date().toISOString();
  await writeBootstrapSeedMarker(layout.bootstrapSeedMarkerPath, {
    status: 'running',
    sha: options.sha,
    startedAt,
  });
  await runStageCommand({
    ...resolveReleaseCommand(layout.releaseRoot, options.project.database.seed),
    env: environment,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await writeBootstrapSeedMarker(layout.bootstrapSeedMarkerPath, {
    status: 'complete',
    sha: options.sha,
    startedAt,
    completedAt: new Date().toISOString(),
  });
  operatorLine('✓ initial product data seeded before activation');
  return true;
}

async function writeBootstrapSeedMarker(
  markerPath: string,
  marker: unknown,
): Promise<void> {
  const validated = BootstrapSeedMarkerSchema.parse(marker);
  await writeFileAtomic(markerPath, `${JSON.stringify(validated)}\n`, { mode: 0o600 });
}
