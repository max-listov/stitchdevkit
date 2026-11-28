import { isSevere, severityRank } from './signature.ts';
import type {
  EpochSeverity,
  EpochStream,
  ServerErrorRow,
  SignatureRow,
} from './window-contract.ts';

/** An nginx 5xx: the route and status that also feed the source's server-error table. */
interface HttpFailure {
  status: number;
  route: string;
}

export interface SignatureObservation {
  signature: string;
  severity: EpochSeverity;
  stream: EpochStream;
  http?: HttpFailure;
}

interface Entry {
  signature: string;
  severity: EpochSeverity;
  countInWindow: number;
  countInEpoch: number;
  firstAt: number;
  lastAt: number;
  /** First time this signature appeared at warn or worse. */
  firstSevereAt: number | undefined;
  streams: Set<EpochStream>;
  http: HttpFailure | undefined;
}

const compareNewestFirst = (left: Entry, right: Entry, windowFrom: number): number => {
  const leftNew = left.firstAt >= windowFrom ? 1 : 0;
  const rightNew = right.firstAt >= windowFrom ? 1 : 0;
  return (
    rightNew - leftNew ||
    right.countInWindow - left.countInWindow ||
    left.signature.localeCompare(right.signature)
  );
};

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();

/**
 * The distinct signatures of one source across the epoch, at most `capacity` of them. A record
 * whose signature finds the table full is counted in `overflowRecords`: it may have been new,
 * so the source reads as partial and is never taken for clean.
 */
export class SignatureTable {
  readonly #entries = new Map<string, Entry>();
  #overflowRecords = 0;

  constructor(
    private readonly capacity: number,
    private readonly windowFrom: number,
  ) {}

  get overflowRecords(): number {
    return this.#overflowRecords;
  }

  /** `at` is already known to lie inside the epoch; `inWindow` says whether it also lies in the window. */
  record(observation: SignatureObservation, at: number, inWindow: boolean): void {
    const severe = isSevere(observation.severity);
    const entry = this.#entries.get(observation.signature);
    if (entry === undefined) {
      if (this.#entries.size >= this.capacity) {
        this.#overflowRecords += 1;
        return;
      }
      this.#entries.set(observation.signature, {
        signature: observation.signature,
        severity: observation.severity,
        countInWindow: inWindow ? 1 : 0,
        countInEpoch: 1,
        firstAt: at,
        lastAt: at,
        firstSevereAt: severe ? at : undefined,
        streams: new Set([observation.stream]),
        http: observation.http,
      });
      return;
    }
    entry.countInEpoch += 1;
    if (inWindow) entry.countInWindow += 1;
    entry.firstAt = Math.min(entry.firstAt, at);
    entry.lastAt = Math.max(entry.lastAt, at);
    entry.streams.add(observation.stream);
    if (severe) entry.firstSevereAt = Math.min(entry.firstSevereAt ?? at, at);
    if (severityRank(observation.severity) > severityRank(entry.severity)) {
      entry.severity = observation.severity;
    }
  }

  /** Earliest record of the epoch in this source, or undefined when it has none. */
  firstSeenAt(): number | undefined {
    const times = [...this.#entries.values()].map((entry) => entry.firstAt);
    return times.length === 0 ? undefined : Math.min(...times);
  }

  /** When a signature that had not been seen before the window first appeared. */
  lastNewSignatureAt(): number | undefined {
    const times = [...this.#entries.values()]
      .filter((entry) => entry.firstAt >= this.windowFrom)
      .map((entry) => entry.firstAt);
    return times.length === 0 ? undefined : Math.max(...times);
  }

  /** The latest moment a warn-or-worse signature (or a 5xx) first appeared. */
  lastSevereFirstAt(): number | undefined {
    const times = [...this.#entries.values()].flatMap((entry) =>
      entry.firstSevereAt === undefined ? [] : [entry.firstSevereAt],
    );
    return times.length === 0 ? undefined : Math.max(...times);
  }

  signatureRows(maxRows: number): { rows: SignatureRow[]; omitted: number } {
    const inWindow = this.#inWindow();
    return {
      rows: inWindow.slice(0, maxRows).map((entry) => ({
        signature: entry.signature,
        severity: entry.severity,
        countInWindow: entry.countInWindow,
        countInEpoch: entry.countInEpoch,
        firstAt: iso(entry.firstAt),
        lastAt: iso(entry.lastAt),
        isNew: entry.firstAt >= this.windowFrom,
        streams: [...entry.streams].sort(),
      })),
      omitted: Math.max(0, inWindow.length - maxRows),
    };
  }

  serverErrorRows(maxRows: number): { rows: ServerErrorRow[]; omitted: number } {
    const failing = this.#inWindow().filter((entry) => entry.http !== undefined);
    failing.sort(
      (left, right) =>
        right.countInWindow - left.countInWindow ||
        left.signature.localeCompare(right.signature),
    );
    return {
      rows: failing.slice(0, maxRows).flatMap((entry) =>
        entry.http === undefined
          ? []
          : [
              {
                status: entry.http.status,
                route: entry.http.route,
                countInWindow: entry.countInWindow,
                firstAt: iso(entry.firstAt),
                lastAt: iso(entry.lastAt),
              },
            ],
      ),
      omitted: Math.max(0, failing.length - maxRows),
    };
  }

  #inWindow(): Entry[] {
    return [...this.#entries.values()]
      .filter((entry) => entry.countInWindow > 0)
      .sort((left, right) => compareNewestFirst(left, right, this.windowFrom));
  }
}
