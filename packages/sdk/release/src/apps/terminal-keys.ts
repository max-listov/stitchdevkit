export type AppsTerminalKey =
  | { type: 'text' | 'paste'; text: string }
  | {
      type: 'key';
      name:
        | 'up'
        | 'down'
        | 'left'
        | 'right'
        | 'page-up'
        | 'page-down'
        | 'home'
        | 'end'
        | 'enter'
        | 'escape'
        | 'backspace'
        | 'delete'
        | 'tab'
        | 'interrupt';
    };

const sequences = new Map<string, string>([
  ['\u001b[A', 'up'],
  ['\u001b[B', 'down'],
  ['\u001b[C', 'right'],
  ['\u001b[D', 'left'],
  ['\u001bOA', 'up'],
  ['\u001bOB', 'down'],
  ['\u001bOC', 'right'],
  ['\u001bOD', 'left'],
  ['\u001b[5~', 'page-up'],
  ['\u001b[6~', 'page-down'],
  ['\u001b[H', 'home'],
  ['\u001b[F', 'end'],
  ['\u001bOH', 'home'],
  ['\u001bOF', 'end'],
  ['\u001b[1~', 'home'],
  ['\u001b[3~', 'delete'],
  ['\u001b[4~', 'end'],
]);
const controlSequence = /^(?:\[[0-?]*[ -/]*[@-~]|O[@-~])/;
const incompleteControlSequence = /^(?:\[[0-?]*[ -/]*|O)$/;
const MAX_PENDING_CONTROL_BYTES = 128;
const terminalSequences = [...sequences.keys(), '\u001b[200~', '\u001b[201~'];

function namedKey(name: string): AppsTerminalKey | undefined {
  switch (name) {
    case 'up':
    case 'down':
    case 'left':
    case 'right':
    case 'page-up':
    case 'page-down':
    case 'home':
    case 'end':
    case 'delete':
      return { type: 'key', name };
    default:
      return undefined;
  }
}

/** Complete control sequences are tokens; incomplete sequences remain bounded pending input. */
export function splitTerminalKeyChunk(
  pending: string,
  chunk: string,
  discardingControl = false,
): { pending: string; keys: string[]; discardingControl?: true } {
  let value = `${pending}${chunk}`;
  let discard = discardingControl;
  const keys: string[] = [];
  while (value.length > 0) {
    if (discard) {
      const end = value.search(/[@-~]/);
      if (end < 0) return { pending: '', keys, discardingControl: true };
      value = value.slice(end + 1);
      discard = false;
      continue;
    }
    if (value.startsWith('\u001b')) {
      const complete = terminalSequences.find((sequence) => value.startsWith(sequence));
      if (complete) {
        keys.push(complete);
        value = value.slice(complete.length);
        continue;
      }
      if (terminalSequences.some((sequence) => sequence.startsWith(value))) break;
      const remainder = controlSequence.exec(value.slice(1))?.[0];
      const control = remainder ? `\u001b${remainder}` : undefined;
      if (control) {
        keys.push(control);
        value = value.slice(control.length);
        continue;
      }
      if (incompleteControlSequence.test(value.slice(1))) {
        if (value.length <= MAX_PENDING_CONTROL_BYTES) break;
        return { pending: '', keys, discardingControl: true };
      }
    }
    const character = [...value][0];
    if (!character) break;
    keys.push(character);
    value = value.slice(character.length);
  }
  return { pending: value, keys };
}

export function terminalKeyEvent(token: string): AppsTerminalKey | undefined {
  const named = sequences.get(token);
  if (named) return namedKey(named);
  if (token === '\u001b') return { type: 'key', name: 'escape' };
  if (token === '\r' || token === '\n') return { type: 'key', name: 'enter' };
  if (token === '\u0003') return { type: 'key', name: 'interrupt' };
  if (token === '\u007f' || token === '\b') return { type: 'key', name: 'backspace' };
  if (token === '\t') return { type: 'key', name: 'tab' };
  const printable =
    token.length > 0 &&
    [...token].every((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 32 && (code < 127 || code > 159);
    });
  return printable ? { type: 'text', text: token } : undefined;
}

/** How long a lone Escape waits for the rest of a control sequence before it is the Escape key. */
export const ESCAPE_TIMEOUT_MS = 35;

/** The timer the decoder's lone-Escape wait runs on; `schedule` returns the way to cancel it. */
export interface EscapeClock {
  schedule(callback: () => void, delayMs: number): () => void;
}

const systemEscapeClock: EscapeClock = {
  schedule(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

export function createTerminalKeyDecoder(
  emit: (key: AppsTerminalKey) => void,
  clock: EscapeClock = systemEscapeClock,
) {
  const decoder = new TextDecoder();
  let pending = '';
  let discardingControl = false;
  let pasted: string | null = null;
  let cancelEscape: (() => void) | undefined;
  const consume = (value: string) => {
    const result = splitTerminalKeyChunk(pending, value, discardingControl);
    pending = result.pending;
    discardingControl = result.discardingControl === true;
    for (const token of result.keys) {
      if (token === '\u001b[200~') {
        pasted = '';
        continue;
      }
      if (token === '\u001b[201~') {
        if (pasted !== null) emit({ type: 'paste', text: pasted });
        pasted = null;
        continue;
      }
      if (pasted !== null) {
        pasted = `${pasted}${token}`.slice(0, 4_096);
        continue;
      }
      const event = terminalKeyEvent(token);
      if (event) emit(event);
    }
    cancelEscape?.();
    cancelEscape = undefined;
    if (pending === '\u001b')
      cancelEscape = clock.schedule(() => {
        const token = pending;
        pending = '';
        if (token === '\u001b') emit({ type: 'key', name: 'escape' });
      }, ESCAPE_TIMEOUT_MS);
  };
  return {
    feed: (bytes: Uint8Array) => consume(decoder.decode(bytes, { stream: true })),
    close: () => {
      cancelEscape?.();
      cancelEscape = undefined;
      pending = '';
      discardingControl = false;
      pasted = null;
    },
  };
}
