import { resolve } from 'node:path';
import { NativeCommandError, runNativeCommand } from 'stitchkit/process';
import { z } from 'zod';
import {
  type BiomeProfile,
  biomeProfileConfig,
  biomeProfileDelta,
  biomeProfileRules,
  nextBiomeProfile,
} from './biome-profile.ts';

const BiomeReportSchema = z.object({
  summary: z.object({
    errors: z.number(),
    warnings: z.number(),
  }),
  diagnostics: z.array(
    z.object({
      category: z.string().optional(),
      location: z.object({ path: z.string().optional() }).optional(),
    }),
  ),
});

interface BiomeProfileReport {
  current: BiomeProfile;
  next: BiomeProfile | null;
  addedRules: string[];
  violations: number;
  files: string[];
  observedRules: string[];
  wrote: boolean;
}

/** Ten minutes: a profile report lints the whole tree, once per operator command. */
const BIOME_REPORT_TIMEOUT_MS = 600_000;
/** The JSON report lists one diagnostic per violation; 64 MiB covers a tree that opens tens of thousands. */
const BIOME_REPORT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

async function runBiome(argv: string[], cwd: string) {
  const [executable, ...args] = argv;
  if (executable === undefined) throw new Error('Biome command must name an executable');
  try {
    return await runNativeCommand({
      executable,
      args,
      cwd,
      envPolicy: 'ambient',
      descendants: 'terminate-after-leader',
      timeoutMs: BIOME_REPORT_TIMEOUT_MS,
      capture: true,
      maxOutputBytes: BIOME_REPORT_MAX_OUTPUT_BYTES,
    });
  } catch (error) {
    if (error instanceof NativeCommandError)
      throw new Error(`Biome profile report did not complete: ${error.message}`, {
        cause: error,
      });
    throw error;
  }
}

export async function inspectNextBiomeProfile(input: {
  root: string;
  packageRoot: string;
  current: BiomeProfile;
  paths: string[];
  write: boolean;
  biomeBinary?: string;
}): Promise<BiomeProfileReport> {
  const next = nextBiomeProfile(input.current);
  if (next === null) {
    return {
      current: input.current,
      next,
      addedRules: [],
      violations: 0,
      files: [],
      observedRules: [],
      wrote: false,
    };
  }
  const biome = input.biomeBinary ?? Bun.which('biome');
  if (!biome) throw new Error('Biome executable not found on PATH');
  const coreRules = biomeProfileRules(input.packageRoot, 'core').filter(
    (rule) => !rule.startsWith('preset:'),
  );
  const result = await runBiome(
    [
      biome,
      'lint',
      '--reporter=json',
      `--config-path=${biomeProfileConfig(input.packageRoot, next)}`,
      ...coreRules.map((rule) => `--skip=${rule}`),
      ...(input.write ? ['--write'] : []),
      ...input.paths,
    ],
    input.root,
  );
  const exitCode = result.exitCode;
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  const parsedJson: unknown = JSON.parse(stdout);
  const parsed = BiomeReportSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error(
      `Biome profile report was unreadable (exit ${exitCode}): ${stderr.trim() || parsed.error.message}`,
    );
  }
  const files = new Set<string>();
  const observedRules = new Set<string>();
  for (const diagnostic of parsed.data.diagnostics) {
    if (diagnostic.location?.path) {
      files.add(resolve(input.root, diagnostic.location.path));
    }
    if (diagnostic.category?.startsWith('lint/')) {
      observedRules.add(diagnostic.category.slice('lint/'.length));
    }
  }
  return {
    current: input.current,
    next,
    addedRules: biomeProfileDelta(input.packageRoot, input.current, next),
    violations: parsed.data.summary.errors + parsed.data.summary.warnings,
    files: [...files].sort(),
    observedRules: [...observedRules].sort(),
    wrote: input.write,
  };
}

export function describeBiomeProfileReport(report: BiomeProfileReport): string {
  if (report.next === null) return `✅ Biome profile ${report.current} is terminal`;
  const action = report.wrote ? 'safe fixes applied' : 'read-only';
  return [
    `Biome profile ${report.current} → ${report.next} (${action})`,
    `adds ${report.addedRules.length}: ${report.addedRules.join(', ')}`,
    `opens ${report.violations} violation(s) in ${report.files.length} file(s)`,
    ...(report.observedRules.length > 0
      ? [`observed: ${report.observedRules.join(', ')}`]
      : []),
    ...report.files.map((file) => `  ${file}`),
  ].join('\n');
}
