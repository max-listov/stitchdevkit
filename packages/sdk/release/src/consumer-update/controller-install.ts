import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { ConsumerUpdateControllerSchema } from '../../../src/consumer-update/owner-contract.ts';
import { inspectInstalledConsumerUpdateController } from '../../../src/consumer-update/owner-state.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import type { hostAppsPlatformPaths } from '../host-apps/paths.ts';

export function installedConsumerUpdateControllerFile(
  paths: ReturnType<typeof hostAppsPlatformPaths>,
): string {
  const root =
    paths.platform === 'darwin'
      ? path.resolve(paths.stateRoot, '../..', 'consumer-updates')
      : path.resolve(paths.stateRoot, '..', 'consumer-updates');
  return path.join(root, 'controller.json');
}

/** Installer-owned bytes, independently readable by the standalone target updater. */
export async function publishInstalledConsumerUpdateController(input: {
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  version: string;
}) {
  const bin = input.paths.nodeReleaseExecutables.devkit;
  if (!bin) throw new Error('consumer-update-controller-installed-command-missing');
  const executable = await realpath(bin);
  const workerExecutable = await realpath(process.execPath);
  const descriptor = ConsumerUpdateControllerSchema.parse({
    schema: 'consumer-update-controller/v1',
    executable,
    digest: await fileSha256(executable),
    version: input.version,
    workerExecutable,
    workerExecutableDigest: await fileSha256(workerExecutable),
  });
  const file = installedConsumerUpdateControllerFile(input.paths);
  await mkdirExactMode(path.dirname(file), { mode: 0o700, recursive: true });
  const attributes = await lstat(path.dirname(file));
  if (
    !attributes.isDirectory() ||
    attributes.isSymbolicLink() ||
    attributes.uid !== process.geteuid?.() ||
    (attributes.mode & 0o022) !== 0
  )
    throw new Error('consumer-update-controller-state-ownership-refused');
  await writeFileAtomic(file, `${JSON.stringify(descriptor)}\n`, {
    mode: 0o600,
    durability: 'directory',
  });
  return { path: file, descriptor };
}

/** The controller record against what the node has installed now, read without refusing. */
type NodeConsumerUpdateController =
  | { status: 'current' }
  | { status: 'stale'; detail: string }
  /** No record, or one that is not the controller of this node: a different problem, which the update does not repair. */
  | { status: 'unavailable'; detail: string };

export async function inspectNodeConsumerUpdateController(
  paths: ReturnType<typeof hostAppsPlatformPaths>,
  signal?: AbortSignal,
): Promise<NodeConsumerUpdateController> {
  signal?.throwIfAborted();
  const bin = paths.nodeReleaseExecutables.devkit;
  if (!bin)
    return { status: 'unavailable', detail: 'this node installs no devkit command' };
  try {
    const inspected = await inspectInstalledConsumerUpdateController({
      stateRoot: path.dirname(installedConsumerUpdateControllerFile(paths)),
      controllerBin: bin,
      ...(signal ? { signal } : {}),
    });
    return inspected.status === 'current'
      ? { status: 'current' }
      : { status: 'stale', detail: inspected.detail };
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      status: 'unavailable',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
