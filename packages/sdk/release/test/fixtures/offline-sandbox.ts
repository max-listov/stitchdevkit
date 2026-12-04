import type {
  DesktopStep,
  DesktopStepResult,
} from '../../src/desktop/desktop-release-steps.ts';

/**
 * How a Mac answers what a desktop release runs under `sandbox-exec`: the two probes of the
 * offline profile and the project's smoke. The answers are the ones measured on a Mac under that
 * profile: the outside address refused at once with `Operation not permitted`, loopback answering.
 * A loopback probe is really sent, so the server DevKit starts for it is what answers.
 */
export interface OfflineSandboxAnswers {
  /** `refused` (the sandbox holds), `down` (no network: a timeout), `open` (the profile is ignored). */
  outside?: 'refused' | 'down' | 'open';
  loopback?: 'open' | 'blocked';
  smokeExitCode?: number;
}

export async function answerOfflineSandbox(
  step: DesktopStep,
  answers: OfflineSandboxAnswers = {},
): Promise<DesktopStepResult | undefined> {
  if (step.argv[0] !== 'sandbox-exec') return undefined;
  const inner = step.argv.slice(3);
  const url = inner.at(-1) ?? '';
  if (inner[0] === 'curl' && url.startsWith('http://192.0.2.1')) {
    const outside = answers.outside ?? 'refused';
    if (outside === 'open') return { exitCode: 0, stdout: '<html></html>', stderr: '' };
    if (outside === 'down')
      return {
        exitCode: 28,
        stdout: '',
        stderr: 'curl: (28) Connection timed out after 5002 milliseconds',
      };
    const verbose = inner.includes('--verbose') || inner.includes('-v');
    return {
      exitCode: 7,
      stdout: '',
      stderr: verbose
        ? "*   Trying 192.0.2.1:80...\n* Immediate connect fail for 192.0.2.1: Operation not permitted\ncurl: (7) Failed to connect to 192.0.2.1 port 80 after 1 ms: Couldn't connect to server\n"
        : "curl: (7) Failed to connect to 192.0.2.1 port 80 after 1 ms: Couldn't connect to server\n",
    };
  }
  if (inner[0] === 'curl') {
    if (answers.loopback === 'blocked')
      return {
        exitCode: 7,
        stdout: '',
        stderr: 'curl: (7) Failed to connect to 127.0.0.1: Operation not permitted',
      };
    const response = await fetch(url);
    return { exitCode: 0, stdout: await response.text(), stderr: '' };
  }
  const exitCode = answers.smokeExitCode ?? 0;
  return {
    exitCode,
    stdout: exitCode === 0 ? '[renderer:READY]\n' : '',
    stderr: exitCode === 0 ? '' : 'health never answered',
  };
}
