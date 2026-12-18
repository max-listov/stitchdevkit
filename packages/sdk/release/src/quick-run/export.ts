import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import {
  type DevStandDeclaration,
  type DevStandDeclarationInput,
  DevStandDeclarationSchema,
  formatDevStandZodIssues,
} from '../dev-stand/contract.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from '../dev-stand/host-driver.ts';
import { isInsideRoot } from '../dev-stand/ownership.ts';
import { QuickRunRefusal } from './contract.ts';
import { loadOwnedQuickRunUnit } from './observe.ts';
import type { QuickRunOwnershipRecord } from './ownership.ts';
import { assertQuickRunSupportedHost } from './preflight.ts';

/** Result of exporting a running or stopped quick-run process into a typed `devkit.dev.ts`. */
export interface ExportQuickRunResult {
  name: string;
  unit: string;
  format: 'devkit.dev.ts';
  path: string | null;
  contents: string;
  declaration: DevStandDeclaration;
  warnings: string[];
}

function relativeEnvFileInsideCwd(cwd: string, envFile: string): string | null {
  if (!isInsideRoot(cwd, envFile) || envFile === cwd) return null;
  const relative = path.posix.relative(cwd, envFile);
  if (relative.length === 0 || relative.startsWith('..') || relative.startsWith('/')) {
    return null;
  }
  return relative;
}

/** Build and validate the `DevStandDeclaration` corresponding to a quick-run ownership record. */
function buildDeclarationFromQuickRun(input: {
  ownership: QuickRunOwnershipRecord;
  slice?: string;
}): { declaration: DevStandDeclaration; warnings: string[] } {
  const { ownership } = input;
  const warnings: string[] = [];

  let envFile: string | undefined;
  if (ownership.envFile !== null) {
    const rel = relativeEnvFileInsideCwd(ownership.cwd, ownership.envFile);
    if (rel !== null) {
      envFile = rel;
    } else {
      warnings.push(
        `envFile "${ownership.envFile}" sits outside "${ownership.cwd}"; copy it inside the project directory and add envFile to devkit.dev.ts`,
      );
    }
  }
  if (ownership.processType !== undefined) {
    warnings.push(
      `processType "${ownership.processType}" is macOS launchd-only and is not carried in devkit.dev.ts`,
    );
  }

  const environmentEntries = Object.entries(ownership.env).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const candidate: DevStandDeclarationInput = {
    id: ownership.name,
    ...(input.slice !== undefined ? { slice: input.slice } : {}),
    ...(envFile !== undefined ? { envFile } : {}),
    roles: [
      {
        id: 'app',
        command: {
          executable: ownership.executable,
          args: [...ownership.args],
        },
        ...(environmentEntries.length > 0
          ? { environment: Object.fromEntries(environmentEntries) }
          : {}),
        memoryMb: Math.max(64, Math.min(65_536, ownership.memoryMb)),
        stopTimeoutMs: ownership.stopTimeoutMs,
        restart: ownership.restart,
        memoryPause: {
          mode: 'pausable',
          reason: `Exported from quick-run process ${ownership.name}`,
        },
      },
    ],
  };

  const parsed = DevStandDeclarationSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new QuickRunRefusal(
      'quick-run-export-refused',
      `cannot export "${ownership.name}" as a valid devkit.dev.ts: ${formatDevStandZodIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  return { declaration: parsed.data, warnings };
}

function renderDevStandDeclarationSource(input: {
  declaration: DevStandDeclaration;
  warnings: readonly string[];
}): string {
  const role = input.declaration.roles[0];
  if (role === undefined) {
    throw new QuickRunRefusal(
      'quick-run-export-refused',
      'exported declaration has no role',
    );
  }
  const lines: string[] = [
    "import { defineDevStand } from 'stitchdevkit/release/dev-stand';",
    '',
  ];
  for (const warning of input.warnings) {
    lines.push(`// Note: ${warning}`);
  }
  lines.push('export default defineDevStand({');
  lines.push(`  id: ${JSON.stringify(input.declaration.id)},`);
  if (input.declaration.slice !== 'dev-stands.slice') {
    lines.push(`  slice: ${JSON.stringify(input.declaration.slice)},`);
  }
  if (input.declaration.envFile !== undefined) {
    lines.push(`  envFile: ${JSON.stringify(input.declaration.envFile)},`);
  }
  lines.push('  roles: [');
  lines.push('    {');
  lines.push(`      id: ${JSON.stringify(role.id)},`);
  lines.push(
    `      command: { executable: ${JSON.stringify(role.command.executable)}, args: ${JSON.stringify(role.command.args)} },`,
  );
  if (role.environment !== undefined && Object.keys(role.environment).length > 0) {
    lines.push(`      environment: ${JSON.stringify(role.environment)},`);
  }
  if (role.memoryMb !== undefined) {
    lines.push(`      memoryMb: ${role.memoryMb},`);
  }
  lines.push(`      stopTimeoutMs: ${role.stopTimeoutMs},`);
  if (role.restart !== undefined) {
    lines.push(`      restart: ${JSON.stringify(role.restart)},`);
  }
  lines.push(
    `      memoryPause: { mode: ${JSON.stringify(role.memoryPause.mode)}, reason: ${JSON.stringify(role.memoryPause.reason)} },`,
  );
  lines.push('    },');
  lines.push('  ],');
  lines.push('});');
  lines.push('');
  return lines.join('\n');
}

/**
 * Graduate an owned quick-run process into a valid, standalone `devkit.dev.ts` declaration
 * that runs the exact same command, environment, limits, and restart policy.
 */
export async function exportQuickRun(input: {
  name: string;
  outPath?: string;
  force?: boolean;
  slice?: string;
  driver?: DevStandHostDriver;
}): Promise<ExportQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'export');
  const owned = await loadOwnedQuickRunUnit({
    name: input.name,
    driver,
  });
  const { declaration, warnings } = buildDeclarationFromQuickRun({
    ownership: owned.ownership,
    ...(input.slice !== undefined ? { slice: input.slice } : {}),
  });
  const contents = renderDevStandDeclarationSource({ declaration, warnings });

  let writtenPath: string | null = null;
  if (input.outPath !== undefined) {
    const resolvedOut = path.resolve(input.outPath);
    const existing = await lstatOrNull(resolvedOut);
    if (existing !== null && !input.force) {
      throw new QuickRunRefusal(
        'quick-run-export-refused',
        `output file "${resolvedOut}" already exists; pass --force to overwrite it`,
      );
    }
    await mkdir(path.dirname(resolvedOut), { recursive: true });
    await writeFileAtomic(resolvedOut, contents, {
      mode: 0o644,
      durability: 'directory',
    });
    writtenPath = resolvedOut;
  }

  return {
    name: owned.ownership.name,
    unit: owned.unit,
    format: 'devkit.dev.ts',
    path: writtenPath,
    contents,
    declaration,
    warnings,
  };
}
