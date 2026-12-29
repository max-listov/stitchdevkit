import { createConnection, createServer, type Server, type Socket } from 'node:net';

/** How long a connection waits for a program to serve it, when the one that did has ended. */
const WAITS_FOR_PROGRAM_MS = 30_000;
/** An answer that has not moved for this long is over: a longer silence inside one is taken for its end. */
const ANSWER_ENDED_MS = 250;

export interface Relay {
  /** Where new connections go from now on; those that are open stay where they are. */
  to(port: number | null): void;
  /** Whether a request passed on to the copy at `port` still has no answer, or one that is being written. */
  answering(port: number): boolean;
  close(): void;
}

const listening = (server: Server, port: number, host: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

/** A port nobody has at the moment, for one copy of the program. */
export async function freePort(host: string): Promise<number> {
  const server = createServer();
  await listening(server, 0, host);
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string')
    throw new Error('dev-stand-reload-port-unknown');
  return address.port;
}

/** Hold the port of a role and pass every connection on, byte for byte, to the copy that serves. */
export async function openRelay(input: {
  readonly host: string;
  readonly port: number;
  readonly to: number;
}): Promise<Relay> {
  const { host } = input;
  let target: number | null = input.to;
  const waiting = new Set<(port: number) => void>();
  const open = new Set<{ readonly port: number; asked: boolean; movedAt: number }>();

  const join = (client: Socket, port: number) => {
    const program = createConnection({ host, port, allowHalfOpen: true });
    const talk = { port, asked: true, movedAt: performance.now() };
    open.add(talk);
    const end = () => {
      open.delete(talk);
      client.destroy();
      program.destroy();
    };
    client.on('error', end).on('close', end);
    program.on('error', end).on('close', end);
    client.on('data', () => {
      talk.asked = true;
    });
    program.on('data', () => {
      talk.asked = false;
      talk.movedAt = performance.now();
    });
    client.pipe(program);
    program.pipe(client);
  };
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (client) => {
    if (target !== null) {
      join(client, target);
      return;
    }
    const leave = () => {
      clearTimeout(timer);
      waiting.delete(go);
    };
    const go = (port: number) => {
      leave();
      client.off('error', leave).off('close', leave);
      join(client, port);
    };
    const timer = setTimeout(() => {
      leave();
      client.destroy();
    }, WAITS_FOR_PROGRAM_MS);
    waiting.add(go);
    client.on('error', leave).on('close', leave);
  });
  await listening(server, input.port, host);
  return {
    to(port) {
      target = port;
      if (port !== null) for (const go of [...waiting]) go(port);
    },
    answering: (port) =>
      [...open].some(
        (talk) =>
          talk.port === port &&
          (talk.asked || performance.now() - talk.movedAt < ANSWER_ENDED_MS),
      ),
    close() {
      server.close();
    },
  };
}
