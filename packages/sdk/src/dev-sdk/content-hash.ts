import { type FileHandle, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, sha256Hex } from '../canonical-json.ts';
import { isMissing } from '../fs-presence.ts';
import { DevSdkRefusal } from './contract.ts';

/** The schema name inside every digest: a change of what is hashed is a change of this name. */
export const DEV_SDK_CONTENT_HASH_SCHEMA = 'dev-sdk-content-hash/v1';

const MAX_SOURCE_FILES = 16_384;
const MAX_SOURCE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * What decides whether a local SDK build can be reused: the files the product names and the
 * build's other inputs. The product chooses both; the function only reads and canonicalises them.
 */
export interface ComputeSdkContentHashInput {
  /** The directory every file is named from. */
  readonly root: string;
  /**
   * Relative POSIX paths of the files that make the SDK: sources, the packer, its configuration.
   * Order and repetition do not matter. A file left out is not part of the key.
   */
  readonly files: readonly string[];
  /**
   * Every other input of the build as plain JSON — a base version, tool versions, peer versions.
   * Key order does not matter.
   */
  readonly inputs?: Readonly<Record<string, unknown>>;
}

/** One file as the digest counts it: its name, its length and the SHA-256 of its bytes. */
type HashedFile = { path: string; size: number; sha256: string };

/** `a/./b`, `./a` and `a//b` name one file; a path that leaves the root or names it is refused. */
function canonicalSourcePath(file: string): string {
  if (typeof file !== 'string' || file.length === 0)
    throw new DevSdkRefusal('dev-sdk-invalid-argument', 'a source file path is empty');
  if (file.includes('\\') || file.includes('\0'))
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `source file "${file}" is not a POSIX relative path`,
    );
  if (path.posix.isAbsolute(file))
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `source file "${file}" is absolute; name it relative to the root`,
    );
  const normal = path.posix.normalize(file);
  if (
    normal === '.' ||
    normal === '..' ||
    normal.startsWith('../') ||
    normal.endsWith('/')
  )
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `source file "${file}" does not name a file inside the root`,
    );
  return normal;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** The real file behind `name`, which may be reached through links that stay inside the root. */
async function resolveSourceFile(realRoot: string, name: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(path.join(realRoot, name));
  } catch (error) {
    const code = errorCode(error);
    if (isMissing(error) || code === 'ENOTDIR')
      throw new DevSdkRefusal(
        'dev-sdk-source-missing',
        `source file "${name}" is missing`,
        {
          cause: error,
        },
      );
    throw new DevSdkRefusal(
      'dev-sdk-source-unreadable',
      `source file "${name}" cannot be resolved (${code ?? 'unknown error'})`,
      { cause: error },
    );
  }
  if (!isInside(realRoot, real))
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `source file "${name}" resolves outside the root, to ${real}`,
    );
  return real;
}

async function readSourceFile(realRoot: string, name: string): Promise<Uint8Array> {
  const real = await resolveSourceFile(realRoot, name);
  let handle: FileHandle;
  try {
    handle = await open(real, 'r');
  } catch (error) {
    throw new DevSdkRefusal(
      'dev-sdk-source-unreadable',
      `source file "${name}" cannot be opened (${errorCode(error) ?? 'unknown error'})`,
      { cause: error },
    );
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile())
      throw new DevSdkRefusal(
        'dev-sdk-source-unreadable',
        `source file "${name}" is not a regular file`,
      );
    if (stats.size > MAX_SOURCE_FILE_BYTES)
      throw new DevSdkRefusal(
        'dev-sdk-invalid-argument',
        `source file "${name}" is ${stats.size} bytes, over ${MAX_SOURCE_FILE_BYTES}`,
      );
    return new Uint8Array(await handle.readFile());
  } catch (error) {
    if (error instanceof DevSdkRefusal) throw error;
    throw new DevSdkRefusal(
      'dev-sdk-source-unreadable',
      `source file "${name}" cannot be read (${errorCode(error) ?? 'unknown error'})`,
      { cause: error },
    );
  } finally {
    await handle.close();
  }
}

async function realRootOf(root: string): Promise<string> {
  if (typeof root !== 'string' || !path.isAbsolute(root))
    throw new DevSdkRefusal('dev-sdk-invalid-argument', `root "${root}" is not absolute`);
  try {
    return await realpath(root);
  } catch (error) {
    throw new DevSdkRefusal(
      isMissing(error) ? 'dev-sdk-source-missing' : 'dev-sdk-source-unreadable',
      `root ${root} cannot be resolved (${errorCode(error) ?? 'unknown error'})`,
      { cause: error },
    );
  }
}

/**
 * The `sdkContentHash` of a local SDK build, for `publishDevSdk` and `inspectDevSdkStatus`: the
 * SHA-256 of the canonical JSON of every named file (path, length, SHA-256 of its bytes, sorted by
 * path) and the build inputs. The root's own location, the working directory and the order of
 * files and keys do not count; a rename, a changed byte or a changed input does. Name and bytes
 * are separate fields, so moving bytes between a name and its content cannot collide. A missing
 * or unreadable file, a path outside the root and a link that leaves it are refused by name.
 *
 * @example
 * const key = await computeSdkContentHash({ root, files, inputs: { baseVersion, toolchain, peers } });
 * await publishDevSdk({ sdkDir, packageName, baseVersion, sdkContentHash: key, head, sourceDir: root, pack });
 * const status = await inspectDevSdkStatus({ sdkDir, currentSourceHash: key }); // current | stale | broken
 */
export async function computeSdkContentHash(
  input: ComputeSdkContentHashInput,
): Promise<string> {
  const realRoot = await realRootOf(input.root);
  if (!Array.isArray(input.files) || input.files.length === 0)
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      'files must name at least one file',
    );
  const names = [...new Set(input.files.map(canonicalSourcePath))].sort();
  if (names.length > MAX_SOURCE_FILES)
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `${names.length} source files exceed the limit of ${MAX_SOURCE_FILES}`,
    );
  const files: HashedFile[] = [];
  let total = 0;
  for (const name of names) {
    const bytes = await readSourceFile(realRoot, name);
    total += bytes.byteLength;
    if (total > MAX_SOURCE_TOTAL_BYTES)
      throw new DevSdkRefusal(
        'dev-sdk-invalid-argument',
        `source files exceed ${MAX_SOURCE_TOTAL_BYTES} bytes in all`,
      );
    files.push({ path: name, size: bytes.byteLength, sha256: sha256Hex(bytes) });
  }
  try {
    return canonicalDigest({
      schema: DEV_SDK_CONTENT_HASH_SCHEMA,
      files,
      inputs: input.inputs ?? {},
    });
  } catch (error) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `inputs are not plain JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
