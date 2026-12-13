import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import {
  NodeCliUsageError,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import {
  type SiteComparison,
  SiteProfileSchema,
  type SiteReport,
  SiteReportSchema,
} from './contract.ts';
import { compareSites } from './report.ts';
import { SiteRefusal, SiteScope } from './scope.ts';
import { verifySite } from './verify.ts';

const USAGE = `${[
  'Usage: devkit site verify --config <profile.json> --report <new.json> --full [--checkpoint <file> [--resume]] [--json]',
  '       devkit site compare <before.json> <after.json> [--json]',
  'verify reads site-profile/v1 and sends GET only to declared loopback listeners or Unix sockets.',
  'Use a new report path. Exit: 0 passed or compared, 1 failed, 2 invalid arguments.',
].join('\n')}\n`;

interface SiteCli {
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  signal?: AbortSignal;
}

function readPath(cwd: string, value: unknown) {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('-'))
    throw new NodeCliUsageError('path-required', null);
  return path.resolve(cwd, value);
}

async function readReport(file: string) {
  const valid = SiteReportSchema.safeParse(
    parseJsonOrNull(await readBoundedRegularFile(file, 512 * 1024 * 1024)),
  );
  if (!valid.success) throw new SiteRefusal('report-invalid');
  return valid.data;
}

function summary(report: SiteReport, scope: SiteScope) {
  const lines = [
    `${report.ok ? 'passed' : 'failed'} pages=${report.pages.length} missing=${report.missing.length} unexpected=${report.unexpected.length}`,
  ];
  for (const id of report.missing.slice(0, 20)) lines.push(`${scope.label(id)} missing`);
  for (const id of report.unexpected.slice(0, 20))
    lines.push(`${scope.label(id)} unexpected`);
  const failed = report.pages.filter((page) => page.issues.length);
  for (const page of failed.slice(0, 20)) {
    const chain = page.hops.map((hop) => hop.status).join(' -> ') || 'unknown';
    lines.push(`${scope.label(page.url)} HTTP ${chain} ${page.issues.join(', ')}`);
  }
  lines.push(`failed pages=${failed.length}`);
  return lines.join('\n');
}

function differences(report: SiteComparison) {
  return [
    `added=${report.added.length} removed=${report.removed.length} changed=${report.changed.length}`,
    ...report.added.map((id) => `${id} added`),
    ...report.removed.map((id) => `${id} removed`),
    ...report.changed.map((change) => `${change.url} ${change.fields.join(', ')}`),
  ].join('\n');
}

async function verify(args: string[], cli: SiteCli, signal: AbortSignal) {
  const options = parseFixedNodeReleaseArguments(args, {
    '--config': 'string',
    '--report': 'string',
    '--full': 'flag',
    '--checkpoint': 'string',
    '--resume': 'flag',
    '--json': 'flag',
  });
  const file = readPath(cli.cwd, options['--config']);
  const output = readPath(cli.cwd, options['--report']);
  const checkpoint =
    options['--checkpoint'] === undefined
      ? undefined
      : {
          file: readPath(cli.cwd, options['--checkpoint']),
          resume: options['--resume'] === true,
        };
  if (
    !options['--full'] ||
    (!checkpoint && options['--resume']) ||
    output === file ||
    checkpoint?.file === file ||
    checkpoint?.file === output
  )
    throw new NodeCliUsageError('arguments-invalid', null);
  const input = SiteProfileSchema.safeParse(
    parseJsonOrNull(await readBoundedRegularFile(file, 48 * 1024 * 1024)),
  );
  if (!input.success) throw new SiteRefusal('profile-invalid');
  const scope = new SiteScope(input.data);
  const report = await verifySite({
    scope,
    directory: path.dirname(file),
    checkpoint,
    signal,
  });
  const body = `${JSON.stringify(report)}\n`;
  await writeFileAtomic(output, body, { mode: 0o600, replace: false });
  cli.stdout(options['--json'] ? body : `${summary(report, scope)}\n`);
  return report.ok ? 0 : 1;
}

export async function runSiteCli(args: readonly string[], cli: SiteCli): Promise<number> {
  const [command, ...rest] = args;
  if (args.includes('--help') || args.includes('-h')) {
    cli.stdout(USAGE);
    return 0;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  const signal = cli.signal
    ? AbortSignal.any([controller.signal, cli.signal])
    : controller.signal;
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    if (command === 'verify') return await verify(rest, cli, signal);
    if (
      command !== 'compare' ||
      (rest.length !== 2 && !(rest.length === 3 && rest[2] === '--json'))
    )
      throw new NodeCliUsageError('arguments-invalid', null);
    const before = readPath(cli.cwd, rest[0]);
    const after = readPath(cli.cwd, rest[1]);
    const comparison = compareSites(await readReport(before), await readReport(after));
    cli.stdout(`${rest[2] ? JSON.stringify(comparison) : differences(comparison)}\n`);
    return 0;
  } catch (cause) {
    if (cause instanceof NodeCliUsageError) {
      cli.stderr(USAGE);
      return 2;
    }
    const reason =
      cause instanceof SiteRefusal
        ? cause.message
        : `site-io-failed ${errnoCodeOf(cause) ?? 'unknown'}`;
    cli.stderr(`devkit site: ${reason}\n`);
    return 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
