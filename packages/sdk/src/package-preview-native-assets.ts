import path from 'node:path';
import { z } from 'zod';
import {
  commandText,
  requireExitZero,
  runFiniteCommand,
  TAR_ENVIRONMENT,
  TAR_EXECUTABLE,
} from './command.ts';

const TAR_TIMEOUT_MS = 60_000;
const TAR_LIST_MAX_BYTES = 4 * 1024 * 1024;
const NATIVE_ASSETS_MAX_BYTES = 1024 * 1024;
const NATIVE_ASSETS_MEMBER = 'package/native-assets.json';

const NativeAssetEntrySchema = z
  .object({
    path: z.string().min(1),
  })
  .loose();

const NativeAssetManifestSchema = z
  .object({
    assets: z.record(z.string(), z.unknown()),
  })
  .loose();

function isGzipArchive(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function normalizeTarMember(entry: string): string {
  return entry.replace(/^\.\//u, '');
}

/**
 * Inspect a packed preview tarball for an incomplete `native-assets.json` manifest.
 *
 * Packages built on Linux without cross-compiled Darwin `.node` addons can pack a valid archive
 * carrying `{ "assets": {} }` (or omit declared native files). Returning explicit diagnostic
 * warnings keeps packaging incomplete previews visible before and during installation.
 */
export async function inspectPreviewNativeAssets(input: {
  archivePath: string;
  bytes: Uint8Array;
  name: string;
  version: string;
}): Promise<string[]> {
  if (!isGzipArchive(input.bytes)) return [];
  const listed = await runFiniteCommand({
    argv: [TAR_EXECUTABLE, '-tzf', input.archivePath],
    cwd: path.dirname(input.archivePath),
    environment: { declared: TAR_ENVIRONMENT },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: TAR_LIST_MAX_BYTES } },
    timeoutMs: TAR_TIMEOUT_MS,
  });
  requireExitZero(listed, `tar -tzf ${input.archivePath}`);
  const rawMembers = commandText(listed, 'stdout', { trim: true })
    .split('\n')
    .filter((line) => line.length > 0);
  const manifestMember = rawMembers.find(
    (entry) => normalizeTarMember(entry) === NATIVE_ASSETS_MEMBER,
  );
  if (manifestMember === undefined) return [];

  const extracted = await runFiniteCommand({
    argv: [TAR_EXECUTABLE, '-xOzf', input.archivePath, manifestMember],
    cwd: path.dirname(input.archivePath),
    environment: { declared: TAR_ENVIRONMENT },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: NATIVE_ASSETS_MAX_BYTES } },
    timeoutMs: TAR_TIMEOUT_MS,
  });
  requireExitZero(extracted, `tar -xOzf ${input.archivePath} ${manifestMember}`);
  const rawManifest = commandText(extracted, 'stdout', { trim: true });

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawManifest);
  } catch {
    return [
      `preview-native-assets-invalid: ${input.name} ${input.version} packs native-assets.json that is not valid JSON; Darwin targets will fail packaging with NATIVE_ASSET_MISSING — verify prepack and rebuild native addons on macOS before releasing Darwin targets`,
    ];
  }
  const parsed = NativeAssetManifestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return [
      `preview-native-assets-invalid: ${input.name} ${input.version} packs native-assets.json without a valid "assets" map; Darwin targets will fail packaging with NATIVE_ASSET_MISSING — verify prepack and rebuild native addons on macOS before releasing Darwin targets`,
    ];
  }

  const entries = Object.entries(parsed.data.assets);
  if (entries.length === 0) {
    return [
      `preview-native-assets-empty: ${input.name} ${input.version} packs native-assets.json with empty assets ({}); Linux-only targets can still package, but Darwin targets will refuse with NATIVE_ASSET_MISSING — pack this preview on macOS (or include compiled Darwin .node addons before packing) if any consumer targets Darwin`,
    ];
  }

  const members = new Set(rawMembers.map(normalizeTarMember));
  const missing: string[] = [];
  for (const [architecture, descriptor] of entries) {
    const asset = NativeAssetEntrySchema.safeParse(descriptor);
    if (!asset.success) {
      missing.push(`${architecture} (missing path)`);
      continue;
    }
    const relative = asset.data.path.replace(/^\.\//u, '');
    if (!members.has(`package/${relative}`)) {
      missing.push(`${architecture} (${relative})`);
    }
  }
  if (missing.length > 0) {
    return [
      `preview-native-assets-missing: ${input.name} ${input.version} declares native assets in native-assets.json that are absent from the packed archive: ${missing.join(', ')}; Darwin targets will refuse with NATIVE_ASSET_MISSING — ensure the native addons are built and included in package.json "files" before running devkit preview add`,
    ];
  }
  return [];
}
