import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { commandText, declaredEnvironment, runFiniteCommand } from 'stitchdevkit';
import { z } from 'zod';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import {
  type SmokeLaunchAgent,
  withSmokeLaunchAgent,
} from './packaged-smoke-launchagent.ts';

const PackagedRuntimeOwnerSmokeResultSchema = z.strictObject({
  status: z.literal('passed'),
  nodeId: z.string().min(1),
  contractVersion: z.number().int().positive(),
  deniedTarget: z.literal(true),
  search: z.literal(true),
  propose: z.literal(true),
  transitionPreview: z.literal(true),
  restart: z.literal('succeeded'),
  restartUnsupported: z.literal(true),
  observe: z.array(z.enum(['snapshot', 'change', 'gap'])).min(2),
  start: z.literal('succeeded'),
  stop: z.literal('succeeded'),
  catalogClean: z.literal(true),
});

export type PackagedRuntimeOwnerSmoke = {
  hostRoot: string;
  workRoot: string;
  runner: string;
  ownerSocket: string;
  residentSocket: string;
  observationSocket: string;
  /** Present only on Darwin: the throwaway LaunchAgent the smoke drives. */
  launchd: { label: string; uid: number; plistFile: string } | null;
};

/** Prepare only policy and consumer code; the package installer remains the sole surface writer. */
async function preparePackagedRuntimeOwnerSmoke(input: {
  hostRoot: string;
  releaseRoot: string;
  launchd: SmokeLaunchAgent | null;
}): Promise<PackagedRuntimeOwnerSmoke> {
  /*
   * Where this platform actually keeps a node, not where Linux keeps one.
   *
   * These five paths were written as literals of the Linux layout, and on Linux
   * they happen to equal what the code resolves — so the gate was green while the
   * fixture was unportable. On macOS the same target root resolves to
   * `Users/<name>/Library/Application Support/StitchDevKit/apps/...`, so the
   * installed surface never found this profile, the owner declared no callers,
   * and the first authorized call answered 403. The refusal was right; the
   * fixture was lying. Asking the same function the product asks keeps Linux
   * byte-for-byte where it was.
   */
  const paths = hostAppsPlatformPaths({ targetRoot: input.hostRoot });
  const profileFile = paths.profileFile;
  const wireConfig = path.join(input.hostRoot, 'etc/stitchwire/node.json');
  const workRoot = path.join(input.hostRoot, 'work');
  const runner = path.join(input.releaseRoot, 'runtime-owner-smoke.ts');
  await mkdir(path.dirname(profileFile), { recursive: true });
  await mkdir(path.dirname(wireConfig), { recursive: true });
  await mkdir(workRoot, { recursive: true });
  await writeFile(
    profileFile,
    `${JSON.stringify(
      {
        schema: 'host-apps-profile/v1',
        /* macOS installs refuse anything but the transitional profile. */
        mode: process.platform === 'darwin' ? 'pm2' : 'systemd',
        nodeId: 'smoke-node',
        environment: 'test',
        stateRoot: paths.stateRoot,
        runtimeOwnerService: {
          nodeConfigFile: '/etc/stitchwire/node.json',
          callers: [
            {
              caller: 'packaged-smoke',
              scopes: [
                'runtime-read',
                'runtime-open',
                'runtime-control',
                'runtime-force',
                'runtime-edit',
              ],
              targets: ['runtime-owner-smoke'],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(wireConfig, `${JSON.stringify({ services: { descriptors: [] } })}\n`);
  const launchd = input.launchd;
  await writeFile(
    runner,
    await readFile(
      path.join(import.meta.dir, 'packaged-runtime-owner-consumer.ts'),
      'utf8',
    ),
  );
  return {
    hostRoot: input.hostRoot,
    workRoot,
    runner,
    ownerSocket: paths.runtimeOwnerSocket,
    residentSocket: paths.residentReadSocket,
    observationSocket: paths.nodeObservationSocket,
    launchd,
  };
}

const SMOKE_OWNER_TIMEOUT_MS = 10 * 60_000;
const SMOKE_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

/** The owning callback encloses preparation, caller validation and execution. */
export async function withPackagedRuntimeOwnerSmoke<T>(
  input: { hostRoot: string; releaseRoot: string },
  action: (fixture: PackagedRuntimeOwnerSmoke) => Promise<T>,
): Promise<T> {
  const use = async (launchd: SmokeLaunchAgent | null) =>
    action(await preparePackagedRuntimeOwnerSmoke({ ...input, launchd }));
  if (process.platform !== 'darwin') return use(null);
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Darwin smoke requires an exact uid');
  const label = `com.stitchdevkit.packaged-smoke.${crypto.randomUUID()}`;
  const home = Bun.env.HOME ?? homedir();
  return withSmokeLaunchAgent(
    {
      uid,
      label,
      plistFile: path.join(home, 'Library/LaunchAgents', `${label}.plist`),
    },
    use,
  );
}

export async function runPackagedRuntimeOwnerSmoke(input: {
  fixture: PackagedRuntimeOwnerSmoke;
  nodeBinary: string;
  cwd: string;
}): Promise<void> {
  const outcome = await runFiniteCommand({
    argv: ['bun', input.fixture.runner],
    cwd: input.cwd,
    environment: declaredEnvironment({
      ...Bun.env,
      DEVKIT_SMOKE_NODE_BINARY: input.nodeBinary,
      DEVKIT_SMOKE_HOST_ROOT: input.fixture.hostRoot,
      DEVKIT_SMOKE_WORK_ROOT: input.fixture.workRoot,
      DEVKIT_SMOKE_OWNER_SOCKET: input.fixture.ownerSocket,
      DEVKIT_SMOKE_RESIDENT_SOCKET: input.fixture.residentSocket,
      DEVKIT_SMOKE_OBSERVATION_SOCKET: input.fixture.observationSocket,
      ...(input.fixture.launchd
        ? {
            DEVKIT_SMOKE_LAUNCHD_LABEL: input.fixture.launchd.label,
            DEVKIT_SMOKE_LAUNCHD_UID: String(input.fixture.launchd.uid),
          }
        : {}),
    }),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: SMOKE_OUTPUT_MAX_BYTES } },
    timeoutMs: SMOKE_OWNER_TIMEOUT_MS,
  });
  const stdout = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
  if (outcome.exitCode !== 0)
    throw new Error(
      `Packaged runtime owner smoke failed (${outcome.exitCode ?? `terminated by ${outcome.signal}`}): ${commandText(outcome, 'stderr', { trim: true, invalid: 'replace' })}`,
    );
  const result = PackagedRuntimeOwnerSmokeResultSchema.safeParse(JSON.parse(stdout));
  if (!result.success)
    throw new Error(
      `Packaged runtime owner smoke returned invalid evidence: ${result.error.message}`,
    );
}
