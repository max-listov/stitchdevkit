import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { BoundedFileReadError, readBoundedRegularFileOrNull } from './bounded-file.ts';
import type { DoctorCheck } from './doctor-schema.ts';

const SKIPPED_DIRECTORIES = new Set([
  '.astro',
  '.cache',
  '.devkit',
  '.git',
  '.next',
  '.nuxt',
  '.output',
  '.release-artifacts',
  '.svelte-kit',
  '.turbo',
  'coverage',
  'dist',
  'docs',
  'node_modules',
  'tmp',
]);

const SCANNED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
]);

const ECOSYSTEM_FILE_PATTERN = /^ecosystem(?:[.-].*)?\.config\.[a-z0-9]+$/i;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[a-z0-9]+$/i;
const MAX_SCANNED_FILES = 500;
const MAX_SCAN_DEPTH = 6;
const MAX_FILE_BYTES = 256 * 1024;

interface Pm2MigrationFinding {
  file: string;
  rule:
    | 'ecosystem-config'
    | 'create-pm2-supervisor'
    | 'runtime-mode'
    | 'stop-exit-policy';
  advice: string;
}

const CONTENT_RULES: ReadonlyArray<{
  rule: Exclude<Pm2MigrationFinding['rule'], 'ecosystem-config'>;
  pattern: RegExp;
  advice: string;
}> = [
  {
    rule: 'create-pm2-supervisor',
    pattern: /\bcreatePm2Supervisor\b/,
    advice:
      'replace createPm2Supervisor with defineApp(...) or createSystemdSupervisor(...) for systemd supervision',
  },
  {
    rule: 'runtime-mode',
    pattern: /\bruntime\.mode\b|\bruntime\s*:\s*\{[^}]*\bmode\s*:/s,
    advice:
      'remove runtime.mode (DevKit supervises production processes directly under systemd via defineApp)',
  },
  {
    rule: 'stop-exit-policy',
    pattern: /\b(?:stopExitPolicy|predecessorStopPolicyAdoptions)\b/,
    advice:
      'remove stopExitPolicy / predecessorStopPolicyAdoptions and declare shutdown.gracePeriodMs (systemd TimeoutStopSec) with clean SIGTERM exit',
  },
];

async function collectFindings(
  root: string,
  directory: string,
  depth: number,
  state: { scanned: number; findings: Pm2MigrationFinding[] },
): Promise<void> {
  if (depth > MAX_SCAN_DEPTH || state.scanned >= MAX_SCANNED_FILES) return;
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true, encoding: 'utf8' });
  } catch {
    /* tolerates: unreadable or transiently absent subdirectories during advisory doctor scan */
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (state.scanned >= MAX_SCANNED_FILES) return;
    if (entry.isSymbolicLink()) continue;
    const absolute = path.join(directory, entry.name);
    const relative = path.relative(root, absolute).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      await collectFindings(root, absolute, depth + 1, state);
      continue;
    }
    if (!entry.isFile()) continue;
    if (ECOSYSTEM_FILE_PATTERN.test(entry.name)) {
      state.findings.push({
        file: relative,
        rule: 'ecosystem-config',
        advice:
          'replace ecosystem config with devkit.dev.ts (defineDevStand) for dev stands or defineApp(...) for production systemd releases, then remove the file',
      });
      continue;
    }
    if (entry.name === 'CHANGELOG.md' || TEST_FILE_PATTERN.test(entry.name)) continue;
    if (!SCANNED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
    state.scanned += 1;
    let text: string | null;
    try {
      text = await readBoundedRegularFileOrNull(absolute, MAX_FILE_BYTES);
    } catch (error) {
      if (error instanceof BoundedFileReadError) {
        /* tolerates: oversized generated/bundled files (>256 KiB) and empty 0-byte files are skipped in the advisory legacy-supervisor migration scan */
        continue;
      }
      throw error;
    }
    if (text === null) continue;
    for (const rule of CONTENT_RULES) {
      if (rule.pattern.test(text)) {
        state.findings.push({ file: relative, rule: rule.rule, advice: rule.advice });
      }
    }
  }
}

/**
 * Minimal migration helper in `devkit-doctor`: detects removed PM2 configuration files and
 * fields (`ecosystem*.config.*`, `createPm2Supervisor`, `runtime.mode`, `stopExitPolicy`)
 * and emits exact guidance to move to `defineApp` / `devkit.dev.ts`.
 * Returns `null` when the repository carries no obsolete PM2 configuration.
 */
export async function pm2MigrationDoctorCheck(root: string): Promise<DoctorCheck | null> {
  const findings: Pm2MigrationFinding[] = [];
  const state = { scanned: 0, findings };
  await collectFindings(root, root, 0, state);
  if (state.findings.length === 0) return null;
  const details = state.findings
    .map((finding) => `${finding.file} [${finding.rule}]: ${finding.advice}`)
    .join('; ');
  return {
    id: 'pm2-migration',
    status: 'warning',
    blocking: false,
    detail: `obsolete PM2 configuration detected (${state.findings.length}): ${details}`,
  };
}
