import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { applicationBundleOf } from '../contract/macos-application.ts';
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
import {
  loadDevStandPassportsByRoot,
  passportOfDevStandEntry,
  resolveDevStandPassportRoot,
} from '../host-apps/dev-stand-discovery.ts';
import {
  adHocRoleId,
  type DiscoveredDevStandUnit,
} from '../host-apps/discovered-unit.ts';
import {
  assertQuickRunProject,
  DEFAULT_QUICK_RUN_ENVIRONMENT,
  QuickRunRefusal,
} from './contract.ts';
import { loadOwnedQuickRunUnit } from './observe.ts';
import {
  type OwnedQuickRunUnitFile,
  type QuickRunOwnershipRecord,
  scanOwnedQuickRunLaunchdAgents,
  scanOwnedQuickRunUnits,
} from './ownership.ts';
import { assertQuickRunSupportedHost } from './preflight.ts';

/** Result of exporting one or more ad-hoc processes into a typed `devkit.dev.ts`. */
export interface ExportQuickRunResult {
  name: string;
  unit: string;
  units?: readonly string[];
  project?: string;
  format: 'devkit.dev.ts';
  path: string | null;
  contents: string;
  declaration: DevStandDeclaration;
  warnings: string[];
}

function relativeInsideBase(baseRoot: string, targetPath: string): string | null {
  if (!isInsideRoot(baseRoot, targetPath)) return null;
  if (targetPath === baseRoot) return '.';
  const relative = path.posix.relative(baseRoot, targetPath);
  if (relative.length === 0 || relative.startsWith('..') || relative.startsWith('/')) {
    return null;
  }
  return relative;
}

function relativeFileInsideBase(baseRoot: string, targetFile: string): string | null {
  const rel = relativeInsideBase(baseRoot, targetFile);
  return rel === null || rel === '.' ? null : rel;
}

function commonPosixAncestor(paths: readonly string[]): string {
  const first = paths[0];
  if (first === undefined) return '/';
  let segments = path.posix.normalize(first).split('/').filter(Boolean);
  for (const current of paths.slice(1)) {
    const next = path.posix.normalize(current).split('/').filter(Boolean);
    let shared = 0;
    while (
      shared < segments.length &&
      shared < next.length &&
      segments[shared] === next[shared]
    ) {
      shared += 1;
    }
    segments = segments.slice(0, shared);
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

function deriveRoleIdForProject(
  ownershipName: string,
  project: string,
  used: Set<string>,
): string {
  const prefix = `${project}-`;
  const rawBase =
    ownershipName.startsWith(prefix) && ownershipName.length > prefix.length
      ? ownershipName.slice(prefix.length)
      : ownershipName;
  const sanitized = rawBase
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  const base = sanitized.length > 0 ? sanitized.slice(0, 64) : 'app';
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base.slice(0, 58)}-${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  return base;
}

type DevStandRoleInput = DevStandDeclarationInput['roles'][number];

function buildRoleFromQuickRun(input: {
  roleId: string;
  ownership: QuickRunOwnershipRecord;
  baseRoot: string;
  includeRoleEnvFile: boolean;
  warnings: string[];
}): { role: DevStandRoleInput; sharedEnvFile?: string } {
  const { ownership, baseRoot, warnings } = input;
  let sharedEnvFile: string | undefined;
  let roleEnvFile: string | undefined;

  if (ownership.envFile !== null) {
    const rel = relativeFileInsideBase(baseRoot, ownership.envFile);
    if (rel !== null) {
      if (input.includeRoleEnvFile) roleEnvFile = rel;
      else sharedEnvFile = rel;
    } else {
      warnings.push(
        `envFile "${ownership.envFile}" sits outside "${baseRoot}"; copy it inside the repository and add envFile to devkit.dev.ts`,
      );
    }
  }

  let relativeCwd: string | undefined;
  if (ownership.cwd !== baseRoot) {
    const relCwd = relativeInsideBase(baseRoot, ownership.cwd);
    if (relCwd !== null && relCwd !== '.') {
      relativeCwd = relCwd;
    } else {
      warnings.push(
        `role "${input.roleId}" working directory "${ownership.cwd}" sits outside "${baseRoot}"; adjust cwd in devkit.dev.ts before running`,
      );
    }
  }

  const environmentEntries = Object.entries(ownership.env).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const darwinBundle = applicationBundleOf(ownership.executable) !== null;
  const role: DevStandRoleInput = {
    id: input.roleId,
    ...(darwinBundle ? { platforms: ['darwin'] } : {}),
    ...(relativeCwd !== undefined ? { cwd: relativeCwd } : {}),
    ...(roleEnvFile !== undefined ? { envFile: roleEnvFile } : {}),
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
    ...(ownership.boot === 'manual' ? { boot: 'manual' } : {}),
    ...(ownership.processType !== undefined
      ? { processType: ownership.processType }
      : {}),
    ...(ownership.readinessUrl !== undefined
      ? { readiness: { kind: 'http', url: ownership.readinessUrl } }
      : {}),
    ...(darwinBundle
      ? {}
      : {
          memoryPause: {
            mode: 'pausable',
            reason: `Exported from ad-hoc process ${ownership.name}`,
          },
        }),
  };

  return {
    role,
    ...(sharedEnvFile !== undefined ? { sharedEnvFile } : {}),
  };
}

function buildDeclarationFromQuickRun(input: {
  ownership: QuickRunOwnershipRecord;
  slice?: string;
}): { declaration: DevStandDeclaration; warnings: string[] } {
  const { ownership } = input;
  const warnings: string[] = [];

  if (ownership.project !== undefined) {
    warnings.push(
      `project "${ownership.project}" is read from .passport.json for devkit.dev.ts stands and is not written into devkit.dev.ts`,
    );
  }
  const deploymentEnvironment =
    ownership.environment === 'local'
      ? 'local'
      : ownership.environment === 'development' || ownership.environment === undefined
        ? undefined
        : undefined;
  if (
    ownership.environment !== undefined &&
    ownership.environment !== 'local' &&
    ownership.environment !== 'development'
  ) {
    warnings.push(
      `environment "${ownership.environment}" is outside devkit.dev.ts deploymentEnvironment ("development" | "local") and defaulted to "development"`,
    );
  }

  const { role, sharedEnvFile } = buildRoleFromQuickRun({
    roleId: 'app',
    ownership,
    baseRoot: ownership.cwd,
    includeRoleEnvFile: false,
    warnings,
  });

  const candidate: DevStandDeclarationInput = {
    id: ownership.name,
    ...(input.slice !== undefined ? { slice: input.slice } : {}),
    ...(deploymentEnvironment !== undefined ? { deploymentEnvironment } : {}),
    ...(sharedEnvFile !== undefined ? { envFile: sharedEnvFile } : {}),
    roles: [role],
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
  if (input.declaration.roles.length === 0) {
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
  if (input.declaration.deploymentEnvironment !== 'development') {
    lines.push(
      `  deploymentEnvironment: ${JSON.stringify(input.declaration.deploymentEnvironment)},`,
    );
  }
  if (input.declaration.envFile !== undefined) {
    lines.push(`  envFile: ${JSON.stringify(input.declaration.envFile)},`);
  }
  lines.push('  roles: [');
  for (const role of input.declaration.roles) {
    lines.push('    {');
    lines.push(`      id: ${JSON.stringify(role.id)},`);
    if (role.platforms !== undefined) {
      lines.push(`      platforms: ${JSON.stringify(role.platforms)},`);
    }
    if (role.cwd !== '.') {
      lines.push(`      cwd: ${JSON.stringify(role.cwd)},`);
    }
    if (role.envFile !== undefined) {
      lines.push(`      envFile: ${JSON.stringify(role.envFile)},`);
    }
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
    if (role.boot !== 'auto') {
      lines.push(`      boot: ${JSON.stringify(role.boot)},`);
    }
    if (role.processType !== undefined) {
      lines.push(`      processType: ${JSON.stringify(role.processType)},`);
    }
    if (role.readiness !== undefined) {
      lines.push(
        `      readiness: { kind: 'http', url: ${JSON.stringify(role.readiness.url)} },`,
      );
    }
    if (role.memoryPause !== undefined) {
      lines.push(
        `      memoryPause: { mode: ${JSON.stringify(role.memoryPause.mode)}, reason: ${JSON.stringify(role.memoryPause.reason)} },`,
      );
    }
    lines.push('    },');
  }
  lines.push('  ],');
  lines.push('});');
  lines.push('');
  return lines.join('\n');
}

async function writeExportedFileIfRequested(input: {
  outPath?: string;
  force?: boolean;
  contents: string;
}): Promise<string | null> {
  if (input.outPath === undefined) return null;
  const resolvedOut = path.resolve(input.outPath);
  const existing = await lstatOrNull(resolvedOut);
  if (existing !== null && !input.force) {
    throw new QuickRunRefusal(
      'quick-run-export-refused',
      `output file "${resolvedOut}" already exists; pass --force to overwrite it`,
    );
  }
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  await writeFileAtomic(resolvedOut, input.contents, {
    mode: 0o644,
    durability: 'directory',
  });
  return resolvedOut;
}

/**
 * Graduate an owned ad-hoc process into a valid, standalone `devkit.dev.ts` declaration
 * preserving command, environment, limits, restart policy, `boot`, `processType`, and `readiness`.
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
  const writtenPath = await writeExportedFileIfRequested({
    ...(input.outPath !== undefined ? { outPath: input.outPath } : {}),
    ...(input.force !== undefined ? { force: input.force } : {}),
    contents,
  });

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

function ownedEntryToDiscoveryStub(owned: OwnedQuickRunUnitFile): DiscoveredDevStandUnit {
  return {
    unit: owned.unit,
    validUnit: true,
    standId: owned.ownership.name,
    declaredProjectId: owned.ownership.project ?? null,
    projectRoot: owned.ownership.cwd,
    roleId: adHocRoleId(owned.ownership.name),
    timer: null,
    management: 'ad-hoc',
    environment: owned.ownership.environment ?? DEFAULT_QUICK_RUN_ENVIRONMENT,
  };
}

/**
 * Graduate every owned ad-hoc process belonging to `project` (via explicit `--project` or
 * nearest ancestor `.passport.json`) into one validated multi-role `devkit.dev.ts`.
 */
export async function exportQuickRunProject(input: {
  project: string;
  outPath?: string;
  force?: boolean;
  slice?: string;
  driver?: DevStandHostDriver;
}): Promise<ExportQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'export');
  const project = assertQuickRunProject(input.project);
  const ownedAll =
    driver.platform === 'darwin'
      ? await scanOwnedQuickRunLaunchdAgents(driver.launchdAgentsDir)
      : await scanOwnedQuickRunUnits(driver.systemdUnitDir);

  const stubs = ownedAll.map(ownedEntryToDiscoveryStub);
  const passports = await loadDevStandPassportsByRoot(stubs);
  const matched: OwnedQuickRunUnitFile[] = [];
  for (let index = 0; index < ownedAll.length; index += 1) {
    const owned = ownedAll[index];
    const stub = stubs[index];
    if (owned === undefined || stub === undefined) continue;
    const passport = passportOfDevStandEntry(passports, stub);
    const effectiveProject = owned.ownership.project ?? passport?.projectId ?? null;
    if (effectiveProject === project) matched.push(owned);
  }
  matched.sort((left, right) => left.ownership.name.localeCompare(right.ownership.name));

  if (matched.length === 0) {
    throw new QuickRunRefusal(
      'quick-run-not-found',
      `no ad-hoc processes found for project "${project}"`,
    );
  }

  let baseRoot: string | null = null;
  if (input.outPath !== undefined) {
    const outDir = path.dirname(path.resolve(input.outPath));
    // tolerates: when --out sits in a not-yet-created directory, keep the resolved POSIX path.
    baseRoot = await realpath(outDir).catch(() => outDir);
  } else {
    for (const item of matched) {
      const passportRoot = resolveDevStandPassportRoot(item.ownership.cwd);
      if (passportRoot !== null) {
        baseRoot = passportRoot;
        break;
      }
    }
    if (baseRoot === null) {
      baseRoot = commonPosixAncestor(matched.map((item) => item.ownership.cwd));
    }
  }

  const warnings: string[] = [];
  const usedRoleIds = new Set<string>();
  const roles: DevStandRoleInput[] = [];
  const envSet = new Set<string>();
  for (const item of matched) {
    envSet.add(item.ownership.environment ?? DEFAULT_QUICK_RUN_ENVIRONMENT);
    const roleId = deriveRoleIdForProject(item.ownership.name, project, usedRoleIds);
    const built = buildRoleFromQuickRun({
      roleId,
      ownership: item.ownership,
      baseRoot,
      includeRoleEnvFile: true,
      warnings,
    });
    roles.push(built.role);
  }

  const deploymentEnvironment =
    envSet.size === 1 && envSet.has('local') ? 'local' : undefined;
  if (
    envSet.size > 1 ||
    (envSet.size === 1 && !envSet.has('development') && !envSet.has('local'))
  ) {
    warnings.push(
      `exported processes declare environment(s) [${[...envSet].sort().join(', ')}]; devkit.dev.ts supports "development" or "local", so deploymentEnvironment defaulted to "development".`,
    );
  }
  const candidate: DevStandDeclarationInput = {
    id: project,
    ...(input.slice !== undefined ? { slice: input.slice } : {}),
    ...(deploymentEnvironment !== undefined ? { deploymentEnvironment } : {}),
    roles,
  };
  const parsed = DevStandDeclarationSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new QuickRunRefusal(
      'quick-run-export-refused',
      `cannot export project "${project}" as a valid devkit.dev.ts: ${formatDevStandZodIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  const contents = renderDevStandDeclarationSource({
    declaration: parsed.data,
    warnings,
  });
  const writtenPath = await writeExportedFileIfRequested({
    ...(input.outPath !== undefined ? { outPath: input.outPath } : {}),
    ...(input.force !== undefined ? { force: input.force } : {}),
    contents,
  });
  const units = matched.map((item) => item.unit);
  return {
    name: project,
    project,
    unit: units[0] ?? project,
    units,
    format: 'devkit.dev.ts',
    path: writtenPath,
    contents,
    declaration: parsed.data,
    warnings,
  };
}
