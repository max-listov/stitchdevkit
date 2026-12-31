import type * as Ffi from 'bun:ffi';
import type { ResumedRest } from './run-rest-state.ts';

/*
 * What a waiting run is while it sleeps.
 *
 * The program of `devkit run` holds 55 to 75 MB for the modules it has loaded, and a waiting run needs none of
 * them. So it replaces itself by this one, in the same process: whoever started it waits for the same PID, the
 * line knows the same process, and the kernel lock that proves it alive stays with it. A bare Bun with this
 * program holds 3 to 4 MB. When its turn is near it replaces itself by `devkit run` again.
 *
 * Both functions are given to that Bun as their own text (`Function.toString`), so neither may use anything of
 * this module, nor `import` or `require`, which a bundler writes anew.
 */

/** A program to become: where it is, and the arguments with its name as the first. */
export interface Program {
  readonly path: string;
  readonly argv: readonly string[];
}

/** The C library, for a program that may load nothing of its own. */
type Libc = Pick<ReturnType<typeof loadLibc>, 'become' | 'outliving'>;

/**
 * The two calls that change the program of a process. `process.execve` would close every open file, the lock of
 * the line among them.
 */
export function loadLibc() {
  const isFfi = (module: object | undefined): module is typeof Ffi =>
    module !== undefined && 'dlopen' in module;
  const ffi = process.getBuiltinModule('bun:ffi');
  if (!isFfi(ffi)) throw new Error('libc-needs-bun');
  const { dlopen, ptr } = ffi;
  const library = process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6';
  const { symbols } = dlopen(library, {
    dup: { args: ['i32'], returns: 'i32' },
    execve: { args: ['ptr', 'ptr', 'ptr'], returns: 'i32' },
  });
  const text = (value: string) => Buffer.from(`${value}\0`);
  const list = (values: readonly string[]) => {
    const texts = values.map(text);
    const addresses = new BigUint64Array(texts.length + 1);
    for (const [index, one] of texts.entries()) addresses[index] = BigInt(ptr(one));
    return { texts, addresses };
  };
  return {
    /** A copy of an open file that the next program has too: Bun marks every file it knows to be closed then. */
    outliving(descriptor: number): number {
      const copy = symbols.dup(descriptor);
      if (copy < 0) throw new Error('descriptor-not-copied');
      return copy;
    },
    /** Become another program. Returns only when the kernel refused. */
    become(
      program: Program,
      environment: Readonly<Record<string, string | undefined>>,
    ): void {
      const path = text(program.path);
      const argv = list(program.argv);
      const variables = list(
        Object.entries(environment).flatMap(([name, value]) =>
          value === undefined ? [] : [`${name}=${value}`],
        ),
      );
      symbols.execve(ptr(path), ptr(argv.addresses), ptr(variables.addresses));
    },
  };
}

/** What the sleeper is told. */
export interface Rest {
  readonly state: ResumedRest;
  /** Who sleeps and who is next (`run-rest.ts`), and where it is told that another run took its place. */
  readonly restFile: string;
  readonly repeatFile: string;
  /** The open file this program came in, in which it leaves its state for the one it becomes. */
  readonly stateFd: number;
  /** The lease under the number the program before this one had it by, which may still be open. */
  readonly leaseWas: number;
  /** The name of the variable that tells `devkit run` of that file. */
  readonly variable: string;
  /** What it becomes when it wakes; the next one when the first is no longer there. */
  readonly programs: readonly Program[];
  /** It wakes when nobody has written the file for so long, and so much longer for each sleeper before it. */
  readonly silentMs: number;
  readonly silentEachMs: number;
  readonly repeatMs: number;
  /** What it says and ends with when it cannot become `devkit run` again. */
  readonly lost: { readonly message: string; readonly exitCode: number };
}

export function sleepInLine(rest: Rest, libc: () => Libc): void {
  const fs = process.getBuiltinModule('node:fs');
  const { state } = rest;
  const { waitId } = state;
  /* The time the run stood in the line before, so that both programs count one wait. */
  const startedAt = performance.now() - state.waitedMs;
  let extensionMs = state.extensionMs;
  let seen = '';
  let heardAt = performance.now();
  let lastLook = heardAt;
  let said = state.saidMs;
  let line: {
    order: string[];
    asleep: { waitId: string }[];
    next: string[];
    behindRaised: string[];
    waitsOn: {
      all: ResumedRest['waits'][number];
      of: Record<string, ResumedRest['waits'][number]>;
    };
  } | null = null;
  const waits = [...state.waits];
  const waited = () => performance.now() - startedAt;

  /* A file that outlived one program outlives the next as well, except where Bun marked it to be closed. */
  const endFormerLease = () => {
    if (rest.leaseWas === state.leaseFd) return;
    try {
      const [own, former] = [fs.fstatSync(state.leaseFd), fs.fstatSync(rest.leaseWas)];
      /* The number may be of another file by now. */
      if (own.ino === former.ino && own.dev === former.dev) fs.closeSync(rest.leaseWas);
    } catch {
      // tolerates: it is closed already.
    }
  };

  const wake = (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP' | null) => {
    clearTimeout(timer);
    watcher?.close();
    /* A signal kept for a listener would be lost with this program: one that comes now ends the process. */
    for (const one of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeAllListeners(one);
    const { become, outliving } = libc();
    /* The copy goes on and this one ends, or each sleep would leave two more files open. The lock is of both. */
    const handOn = (descriptor: number) => {
      const copy = outliving(descriptor);
      fs.closeSync(descriptor);
      return copy;
    };
    const stateFd = handOn(rest.stateFd);
    const left = Buffer.from(
      JSON.stringify({
        ...state,
        leaseFd: handOn(state.leaseFd),
        waitedMs: waited(),
        extensionMs,
        saidMs: said,
        waits,
        signal,
      }),
    );
    fs.ftruncateSync(stateFd, 0);
    for (let at = 0; at < left.length; )
      at += fs.writeSync(stateFd, left, at, left.length - at, at);
    const { BUN_BE_BUN: _, ...environment } = Bun.env;
    for (const program of rest.programs)
      become(program, { ...environment, [rest.variable]: String(stateFd) });
    process.stderr.write(`${rest.lost.message}\n`);
    process.exit(rest.lost.exitCode);
  };

  /** What the others say of the line; the same as before while nobody has written it. */
  const look = () => {
    try {
      const { ino, mtimeMs, size } = fs.statSync(rest.restFile);
      const now = `${ino} ${mtimeMs} ${size}`;
      if (now === seen) return;
      line = JSON.parse(fs.readFileSync(rest.restFile, 'utf8'));
      seen = now;
      heardAt = performance.now();
    } catch {
      // tolerates: a file that is not there or not whole is the same as nobody writing it, and that wakes the run.
    }
  };

  const isReplaced = () => {
    try {
      const { supersededBy } = JSON.parse(fs.readFileSync(rest.repeatFile, 'utf8'));
      return supersededBy !== null;
    } catch {
      // tolerates: a run that is never taken for another one has no such file.
      return false;
    }
  };

  const keepWaitsOn = () => {
    const on = line?.waitsOn.of[waitId] ?? line?.waitsOn.all;
    const last = waits.at(-1);
    if (on === undefined || waits.length >= state.mostWaits) return;
    const same =
      last !== undefined &&
      JSON.stringify([last.resource, last.holders]) ===
        JSON.stringify([on.resource, on.holders]);
    if (!same)
      waits.push({ resource: on.resource, holders: on.holders, from: Date.now() });
  };

  const say = () => {
    said = waited();
    const place = (line?.order.indexOf(waitId) ?? -1) + 1;
    const on = waits.at(-1);
    const names = (on?.holders ?? []).flatMap(({ label, project }) =>
      label === null
        ? []
        : [`${JSON.stringify(label)}${project === null ? '' : ` of ${project}`}`],
    );
    const facts = [
      ...(place > 0 ? [`number ${place} of ${line?.order.length} in the line`] : []),
      ...(names.length > 0
        ? [
            `waits for ${on?.resource ? `"${on.resource}", held by ` : ''}${names.join(', ')}`,
          ]
        : []),
    ];
    process.stderr.write(
      `→ waiting for a run place, ${Math.round(said / 1_000)} s of ${Math.round(state.seconds + extensionMs / 1_000)} s${facts.length > 0 ? `: ${facts.join(', ')}` : ''}\n`,
    );
  };

  /** Look, and then wait for what is written or for the first moment something is due. */
  const turn = () => {
    const now = performance.now();
    /* The time since the last look was spent in the line as it stood then. */
    const isBehindRaised = () => line?.behindRaised.includes(waitId) === true;
    if (isBehindRaised()) extensionMs += now - lastLook;
    lastLook = now;
    look();
    keepWaitsOn();
    const before = line?.asleep.findIndex((one) => one.waitId === waitId) ?? 0;
    const silentAt = heardAt + rest.silentMs + rest.silentEachMs * Math.max(0, before);
    const left = isBehindRaised()
      ? Number.POSITIVE_INFINITY
      : state.seconds * 1_000 + extensionMs - waited();
    if (line?.next.includes(waitId) || now >= silentAt || left <= 0 || isReplaced())
      wake(null);
    if (waited() - said >= rest.repeatMs) say();
    clearTimeout(timer);
    timer = setTimeout(
      turn,
      Math.ceil(
        Math.max(1, Math.min(silentAt - now, left, said + rest.repeatMs - waited())),
      ),
    );
  };

  endFormerLease();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(signal, () => wake(signal));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: ReturnType<typeof fs.watch> | undefined;
  try {
    const names = [rest.restFile, rest.repeatFile].map((file) =>
      file.slice(file.lastIndexOf('/') + 1),
    );
    watcher = fs.watch(
      rest.restFile.slice(0, rest.restFile.lastIndexOf('/')),
      (_, name) => {
        if (name === null || names.some((one) => name.includes(one))) turn();
      },
    );
    /* A directory nobody can watch any more is the silence of the others, and that wakes the run. */
    watcher.on('error', () => watcher?.close());
  } catch {
    // tolerates: a machine with no watch left to give; the silence wakes the run.
  }
  turn();
}
