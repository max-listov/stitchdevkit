import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readTextOrNull } from '../packages/sdk/src/fs-presence.ts';
import { junitFileTimes } from './junit-summary.ts';

export function coverageResultsFile(directory: string): string {
  return path.join(directory, 'results.xml');
}

const QUOTE = String.fromCharCode(34);

function decodeXml(text: string): string {
  return text
    .replaceAll('&quot;', QUOTE)
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function skippedNames(raw: string): string[] {
  const names: string[] = [];
  for (const testcase of raw.split('<testcase').slice(1)) {
    if (!testcase.includes('<skipped')) continue;
    const name = testcase.split(`name=${QUOTE}`)[1]?.split(QUOTE)[0];
    if (name) names.push(decodeXml(name));
  }
  return names;
}

/** An absent standalone report has no names; a successful phase requires a report. */
export async function skippedTests(directory: string): Promise<string[]> {
  const raw = await readTextOrNull(coverageResultsFile(directory));
  return raw === null ? [] : skippedNames(raw);
}

function count(header: string, name: string): number {
  const raw = header.split(` ${name}=${QUOTE}`)[1]?.split(QUOTE)[0];
  const value = Number(raw);
  if (raw === undefined || raw === '' || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`JUnit report has no valid ${name} count`);
  return value;
}

/** Bun's own complete report, checked against its cases rather than an exit code alone. */
export function completeJunit(raw: string) {
  const xml = raw.trim().replace(/^<\?xml[^>]*>\s*/, '');
  const header = /^<testsuites\b[^>]*>/.exec(xml)?.[0];
  if (!header || !xml.endsWith('</testsuites>'))
    throw new Error('JUnit report is empty or incomplete');
  const body = xml.slice(header.length, -'</testsuites>'.length);
  const stack: string[] = [];
  let cases = 0;
  let skipped = 0;
  let failed = 0;
  let fileSuites = 0;
  let offset = 0;
  let roots = 0;
  const attributePattern = new RegExp(
    `\\s+([\\w:-]+)\\s*=\\s*${QUOTE}[^${QUOTE}]*${QUOTE}`,
    'g',
  );
  for (const match of xml.matchAll(/<(\/?)([\w-]+)\b([^<>]*?)(\/?)>/g)) {
    const [, closing, name, attributes, selfClosing] = match;
    if (xml.slice(offset, match.index).includes('<'))
      throw new Error('JUnit report contains malformed tag bytes');
    offset = match.index + match[0].length;
    if (!name) throw new Error('JUnit tag is unavailable');
    const names = new Set<string>();
    const unmatched = (attributes ?? '').replace(
      attributePattern,
      (_tag, name: string) => {
        if (names.has(name)) throw new Error('JUnit tag contains duplicate attributes');
        names.add(name);
        return '';
      },
    );
    if (unmatched.trim() !== '' || (closing && (names.size > 0 || selfClosing === '/')))
      throw new Error('JUnit report contains malformed tag attributes');
    if (closing) {
      if (stack.pop() !== name) throw new Error('JUnit report has mismatched tags');
      continue;
    }
    if (stack.length === 0) {
      roots += 1;
      if (name !== 'testsuites' || roots !== 1)
        throw new Error('JUnit report must have exactly one root');
    }
    if (name === 'testsuites' && stack.length !== 0)
      throw new Error('JUnit report has nested roots');
    if (name === 'testcase') {
      if (stack.at(-1) !== 'testsuite') throw new Error('JUnit case has no file suite');
      cases += 1;
    }
    if (name === 'testsuite' && stack.at(-1) === 'testsuites') fileSuites += 1;
    if (name === 'skipped') {
      if (stack.at(-1) !== 'testcase') throw new Error('JUnit skip has no test case');
      skipped += 1;
    }
    if (name === 'failure' || name === 'error') failed += 1;
    if (selfClosing !== '/' && !attributes?.trimEnd().endsWith('/')) stack.push(name);
  }
  if (xml.slice(offset).includes('<'))
    throw new Error('JUnit report contains malformed tag bytes');
  const tests = count(header, 'tests');
  const failures = count(header, 'failures');
  const skippedCount = count(header, 'skipped');
  const assertions = count(header, 'assertions');
  if (
    stack.length ||
    tests === 0 ||
    tests !== cases ||
    skippedCount !== skipped ||
    failures !== 0 ||
    failed !== 0 ||
    skipped > cases
  )
    throw new Error('JUnit report is incomplete or contains failed tests');
  const files = junitFileTimes(raw);
  if (
    files.length === 0 ||
    files.length !== fileSuites ||
    files.some(
      (file) =>
        path.isAbsolute(file.file) ||
        path.normalize(file.file) !== file.file ||
        file.file.startsWith('../'),
    ) ||
    new Set(files.map((file) => file.file)).size !== files.length
  )
    throw new Error('JUnit report has missing or duplicate file suites');
  return { body, tests, assertions, skippedCount, skipped: skippedNames(raw), files };
}

function completeLcov(raw: string): string {
  let source = false;
  let records = 0;
  let lines = 0;
  for (const line of raw.trim().split('\n')) {
    if (line.startsWith('SF:')) {
      if (source || line.slice(3).trim() === '')
        throw new Error('LCOV source is incomplete');
      source = true;
    } else if (line === 'end_of_record') {
      if (!source) throw new Error('LCOV record has no source');
      source = false;
      records += 1;
    } else if (line.startsWith('DA:')) {
      const [number, hits] = line.slice(3).split(',');
      if (
        !source ||
        !number ||
        !hits ||
        !Number.isSafeInteger(Number(number)) ||
        Number(number) < 1 ||
        !Number.isSafeInteger(Number(hits)) ||
        Number(hits) < 0
      )
        throw new Error('LCOV line is malformed');
      lines += 1;
    }
  }
  if (source || records === 0 || lines === 0)
    throw new Error('LCOV report is empty or incomplete');
  return raw;
}

export function completeCoveragePhase(lcov: string, junit: string) {
  return { lcov: completeLcov(lcov), ...completeJunit(junit) };
}

export async function readCoveragePhase(directory: string) {
  const lcov = completeLcov(await readFile(path.join(directory, 'lcov.info'), 'utf8'));
  const junit = completeJunit(await readFile(coverageResultsFile(directory), 'utf8'));
  return { lcov, ...junit };
}

/** Preserve raw suites and all LCOV records; the existing floor parser unions source lines. */
export function mergedCoverageReports(
  reports: readonly Awaited<ReturnType<typeof readCoveragePhase>>[],
  wallSeconds: number,
) {
  if (reports.length === 0) throw new Error('No coverage phases completed');
  const files = reports.flatMap((report) => report.files);
  if (new Set(files.map((file) => file.file)).size !== files.length)
    throw new Error('A test file ran in more than one coverage phase');
  const tests = reports.reduce((sum, report) => sum + report.tests, 0);
  const assertions = reports.reduce((sum, report) => sum + report.assertions, 0);
  const skipped = reports.flatMap((report) => report.skipped);
  const junit =
    '<testsuites name=' +
    QUOTE +
    'bun test phases' +
    QUOTE +
    ' tests=' +
    QUOTE +
    tests +
    QUOTE +
    ' assertions=' +
    QUOTE +
    assertions +
    QUOTE +
    ' failures=' +
    QUOTE +
    '0' +
    QUOTE +
    ' skipped=' +
    QUOTE +
    skipped.length +
    QUOTE +
    ' time=' +
    QUOTE +
    wallSeconds +
    QUOTE +
    '>\n' +
    reports.map((report) => report.body).join('\n') +
    '\n</testsuites>\n';
  completeJunit(junit);
  return {
    lcov: reports.map((report) => report.lcov).join('\n'),
    junit,
    files,
    tests,
    skipped,
  };
}
