import { mkdir, readdir, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import {
  type ProductBriefStatus,
  ProductBriefStatusSchema,
  type ProductDescription,
  type ProductInstallReport,
  ProductInstallReportSchema,
  productCommand,
} from 'stitchkit/products';
import type { ProductMachine } from 'stitchkit/products/install';
import {
  type CommandEnvironment,
  type CommandOutcome,
  commandText,
  currentProcessEnvironment,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';

/** One release the proof installs, sealed with the key of the proof. */
export interface ProofRelease {
  readonly folder: string;
  readonly version: string;
  /** The installer, copied out of the folder: the one that runs is not the one a check damages. */
  readonly installer: string;
}

/** How one run of `install.sh` ended. */
export interface InstallerRun {
  readonly exitCode: number | null;
  readonly report: ProductInstallReport | null;
  /** The last line of stderr, which the contract makes the reason of a failure. */
  readonly reason: string;
  readonly milliseconds: number;
}

/** When a run is ended before it is done. */
interface StopOptions {
  readonly stopAfter?: {
    readonly milliseconds: number;
    readonly signal: 'SIGTERM' | 'SIGKILL';
  };
  readonly stopWhenCommandGone?: boolean;
}

const RUN_TIMEOUT_MS = 15 * 60_000;
const ANSWER_TIMEOUT_MS = 30_000;
/** The command that answers for the product on this computer. */
export const commandHere = (product: ProductDescription) =>
  productCommand(product, process.platform === 'darwin' ? 'darwin' : 'linux');

/** Between two looks at the installed command: a look is one or three `stat` calls. */
const COMMAND_WATCH_MS = 2;
const OUTPUT_BYTES = 8 * 1024 * 1024;
const VERSION = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?/;

/** What a clean machine does not have, and this one may keep among the programs of the system. */
const RUNTIMES = new Set(['bun', 'bunx', 'node', 'nodejs', 'npm', 'npx']);

/** What an installer needs of the machine; everything else of the environment stays out. */
const PASSED = [
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
];

function lastLine(outcome: CommandOutcome, channel: 'stdout' | 'stderr'): string {
  const text = commandText(outcome, channel, { trim: true, invalid: 'replace' });
  return text.slice(text.lastIndexOf('\n') + 1).trim();
}

/**
 * A home folder with nothing in it. The session bus and the runtime folder of the account are not
 * passed, so an installer that restarts a service of the user does not reach the one that runs here.
 */
export class ProofHome {
  readonly #variables: Readonly<Record<string, string | undefined>>;
  #environment: CommandEnvironment;
  readonly #temporary: string;

  constructor(
    readonly root: string,
    private readonly product: ProductDescription,
    /** The public key the releases of the proof are sealed with. */
    private readonly publicKeyFile: string,
    environment: Readonly<Record<string, string>>,
  ) {
    const ambient = currentProcessEnvironment();
    this.#temporary = `${root}.tmp`;
    this.#variables = {
      ...Object.fromEntries(PASSED.map((name) => [name, ambient[name]])),
      HOME: root,
      TMPDIR: this.#temporary,
      PATH: `${root}/.local/bin:${root}/.bun/bin:${ambient.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
      ...environment,
    };
    this.#environment = declaredEnvironment(this.#variables);
  }

  async create(): Promise<this> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await mkdir(this.#temporary, { recursive: true, mode: 0o700 });
    return this;
  }

  /**
   * Run the installer the way an application does. `stopAfter` ends its whole process group at a
   * time, `stopWhenCommandGone` at the moment the installed command is no longer there.
   */
  async install(
    release: ProofRelease,
    options: StopOptions & {
      readonly version?: string;
      /** Let the installer ask the web, as a person without a folder does. */
      readonly download?: boolean;
    } = {},
  ): Promise<InstallerRun> {
    return await this.#run(
      [
        release.installer,
        '--version',
        options.version ?? release.version,
        '--pubkey',
        this.publicKeyFile,
        '--no-install-bun',
        '--json',
        ...(options.download ? [] : ['--from', release.folder]),
      ],
      options,
    );
  }

  /** Return to the version before this one, with the script the installer left in this home. */
  async previous(): Promise<InstallerRun> {
    const script = path.join(
      this.root,
      '.local/share',
      this.product.id,
      'program/install.sh',
    );
    return await this.#run([script, '--previous', '--json']);
  }

  async #run(args: readonly string[], options: StopOptions = {}): Promise<InstallerRun> {
    const started = performance.now();
    const { stopAfter } = options;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    const outcome = await runFiniteCommand({
      argv: ['/bin/bash', ...args],
      cwd: this.root,
      environment: this.#environment,
      stdin: new Uint8Array(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_BYTES } },
      timeoutMs: RUN_TIMEOUT_MS,
      onLeaderStarted: (leader) => {
        const stop = (signal: 'SIGTERM' | 'SIGKILL') => {
          try {
            process.kill(-leader.pid, signal);
          } catch {
            // tolerates: the installer ended before its time came; its own exit code says how.
          }
        };
        const watch = async () => {
          if (ended) return;
          if ((await this.command()) === null) stop('SIGTERM');
          else timer = setTimeout(watch, COMMAND_WATCH_MS);
        };
        if (stopAfter !== undefined)
          timer = setTimeout(() => stop(stopAfter.signal), stopAfter.milliseconds);
        else if (options.stopWhenCommandGone) timer = setTimeout(watch, 0);
      },
    }).finally(() => {
      ended = true;
      clearTimeout(timer);
    });
    const report = ProductInstallReportSchema.safeParse(
      parseJsonOrNull(lastLine(outcome, 'stdout')),
    );
    return {
      exitCode: outcome.exitCode,
      report: report.success ? report.data : null,
      reason: lastLine(outcome, 'stderr'),
      milliseconds: performance.now() - started,
    };
  }

  /** The product's command inside this home, or `null`; a command of the machine itself is not it. */
  async command(): Promise<string | null> {
    const command = commandHere(this.product);
    const candidates = command.startsWith('~/')
      ? [path.join(this.root, command.slice(2))]
      : command.startsWith('/')
        ? []
        : ['.local/bin', '.bun/bin', 'bin'].map((bin) =>
            path.join(this.root, bin, command),
          );
    for (const candidate of candidates) {
      try {
        if ((await stat(candidate)).isFile()) return candidate;
      } catch {
        // tolerates: not in this folder; the caller says what it means that it is in none.
      }
    }
    return null;
  }

  /**
   * How the installed command answers its version in the terminal of a machine that has nothing but the
   * system: `HOME`, and the programs of the system without Bun or Node among them.
   */
  async bareVersion(): Promise<{ version: string | null; said: string }> {
    const outcome = await this.#ask(
      ['--version'],
      declaredEnvironment({ HOME: this.root, PATH: await this.#systemPrograms() }),
    );
    if (outcome === null) return { version: null, said: 'it is not installed' };
    const text = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
    return {
      version: outcome.exitCode === 0 ? (VERSION.exec(text)?.[0] ?? null) : null,
      said: `exit ${outcome.exitCode ?? outcome.signal}: ${lastLine(outcome, 'stderr') || text}`,
    };
  }

  /** From now on everything here sees the PATH of ssh or a window: the programs of the system, without Bun or Node. */
  async seesOnlyTheSystem(): Promise<void> {
    this.#environment = declaredEnvironment({
      ...this.#variables,
      PATH: await this.#systemPrograms(),
    });
  }

  /** `/usr/bin:/bin`, as links to all but the runtimes a machine may have put there. */
  async #systemPrograms(): Promise<string> {
    const programs = `${this.root}.system`;
    await mkdir(programs, { recursive: true });
    for (const folder of ['/usr/bin', '/bin'])
      for (const name of await readdir(folder)) {
        if (RUNTIMES.has(name)) continue;
        // tolerates: /bin and /usr/bin hold one name twice; the first is the one a PATH would find.
        await symlink(path.join(folder, name), path.join(programs, name)).catch(() => {});
      }
    return programs;
  }

  async #ask(
    args: readonly string[],
    environment: CommandEnvironment = this.#environment,
  ): Promise<CommandOutcome | null> {
    const command = await this.command();
    if (command === null) return null;
    return await runFiniteCommand({
      argv: [command, ...args],
      cwd: this.root,
      environment,
      stdin: new Uint8Array(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_BYTES } },
      timeoutMs: ANSWER_TIMEOUT_MS,
    });
  }

  /** The version the installed command answers, or `null` when it is absent or does not answer. */
  async version(): Promise<string | null> {
    const outcome = await this.#ask(['--version']);
    if (outcome?.exitCode !== 0) return null;
    const text = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
    return VERSION.exec(text)?.[0] ?? null;
  }

  /** `status --brief --json`: the answer, or what is wrong with it. */
  async briefStatus(): Promise<ProductBriefStatus | string> {
    const outcome = await this.#ask(['status', '--brief', '--json']);
    if (outcome === null) return 'the command is not installed';
    if (outcome.exitCode !== 0) return `it exited ${outcome.exitCode ?? outcome.signal}`;
    const text = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
    if (text.includes('\n')) return 'it printed more than one line';
    const status = ProductBriefStatusSchema.safeParse(parseJsonOrNull(text));
    return status.success
      ? status.data
      : `it does not follow the contract: ${status.error.issues[0]?.path.join('.')} ${status.error.issues[0]?.message}`;
  }

  /** This home as a machine of `stitchkit/products/install`. */
  machine(): ProductMachine {
    return {
      id: path.basename(this.root),
      run: async ({ script, signal, onOutput }) => {
        const outcome = await runFiniteCommand({
          argv: ['/bin/bash', '-s'],
          cwd: this.root,
          environment: this.#environment,
          stdin: new TextEncoder().encode(script),
          descendants: 'terminate-after-leader',
          output: { stream: onOutput },
          signal,
        });
        return { exitCode: outcome.exitCode };
      },
      shareFolder: async (folder) => folder,
    };
  }
}
