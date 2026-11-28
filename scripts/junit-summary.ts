/**
 * What a parallel suite run says about its own parallelism, read from the report it wrote.
 *
 * `--parallel=N` is a number somebody chose, and the only evidence that it is a good one is in
 * the report: each file's own time, against the wall clock of the whole run. If the sum of the
 * files' times is close to N times the wall, the workers were busy and one more would help; if
 * it is far below, the run was waiting on one long file or on the machine, and another worker
 * would only add memory. The report is deleted with the scratch directory, so without this
 * the evidence exists only while the run does.
 */
export interface JunitFileTime {
  file: string;
  seconds: number;
}

const QUOTE = String.fromCharCode(34);

function attribute(line: string, name: string): string | null {
  return line.split(` ${name}=${QUOTE}`)[1]?.split(QUOTE)[0] ?? null;
}

/**
 * The time of every test file in a JUnit report: its top-level suites, which are the lines
 * indented by exactly two spaces. Nested suites (a `describe`) are inside a file's time
 * already, and counting them would count it twice.
 */
export function junitFileTimes(report: string): JunitFileTime[] {
  const files: JunitFileTime[] = [];
  for (const line of report.split('\n')) {
    if (!line.startsWith('  <testsuite ')) continue;
    const file = attribute(line, 'file');
    const seconds = Number(attribute(line, 'time'));
    if (file === null || !Number.isFinite(seconds)) continue;
    files.push({ file: file.replaceAll('&amp;', '&'), seconds });
  }
  return files;
}

/** One line of arithmetic and the files that dominate it. */
export function describeSuiteTiming(input: {
  files: readonly JunitFileTime[];
  wallSeconds: number;
  workers: number;
  slowest?: number;
}): string {
  const total = input.files.reduce((sum, entry) => sum + entry.seconds, 0);
  const parallelism = input.wallSeconds > 0 ? total / input.wallSeconds : 0;
  const slowest = [...input.files]
    .sort((left, right) => right.seconds - left.seconds)
    .slice(0, input.slowest ?? 5)
    .map((entry) => `${entry.file} ${entry.seconds.toFixed(1)}s`);
  return `suite timing: ${input.files.length} files, ${total.toFixed(1)}s of file time in ${input.wallSeconds.toFixed(1)}s wall = effective parallelism ${parallelism.toFixed(2)} of ${input.workers} workers; slowest: ${slowest.join(', ')}`;
}
