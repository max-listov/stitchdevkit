import { expect, test } from 'bun:test';
import { chmod, readFile } from 'node:fs/promises';
import path from 'node:path';
import { absentPath } from '../../../../test/fixtures/temp-root.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import {
  supervisorHandoffWireNode,
  withdrawPredecessorWireBindings,
} from '../src/engine/stages/supervisor-handoff-wire.ts';
import { runNodeServiceDeclare } from '../src/node/service/declare-cli.ts';
import { wireServiceSocketRoot } from '../src/node/service/wire-service-socket.ts';
import { declareArgs, node, POLICY, run, SERVICE } from './fixtures/wire-service-node.ts';

type Node = Awaited<ReturnType<typeof node>>;

/** A deployment whose PM2 release serves the service on a socket of that release, as it does on a node. */
async function servedFromAReleaseSocket(n: Node) {
  const stateRoot = path.join(n.root, 's');
  const directory = path.join(wireServiceSocketRoot(stateRoot), 'k');
  await mkdirExactMode(directory, { mode: 0o700, recursive: true });
  const socketPath = path.join(directory, 's');
  const listener = Bun.listen({ unix: socketPath, socket: { data() {} } });
  await chmod(socketPath, 0o600);
  await run(
    runNodeServiceDeclare,
    n.root,
    declareArgs(n).map((word) => (word === n.socketPath ? socketPath : word)),
  );
  return { stateRoot, socketPath, listener };
}

const declaration = (n: Node) => path.join(n.paths.serviceRoot, `${SERVICE}.json`);
const bindingOf = async (n: Node) =>
  JSON.parse(await readFile(declaration(n), 'utf8')).binding.socketPath;
const onNode = <T>(n: Node, action: () => Promise<T>) =>
  supervisorHandoffWireNode.run({ targetRoot: n.root }, action);

test('the handoff takes back the service its PM2 release published, and publishes it again when the target does not start', async () => {
  const n = await node();
  await n.writeProfile(POLICY);
  const released = await servedFromAReleaseSocket(n);
  try {
    const taken = await onNode(n, () =>
      withdrawPredecessorWireBindings({ stateRoot: released.stateRoot }),
    );
    expect(taken.services).toEqual([SERVICE]);
    expect(await Bun.file(declaration(n)).exists()).toBeFalse();
    expect(JSON.parse(await readFile(n.wire, 'utf8')).services.descriptors).toEqual([
      '/another/service.json',
    ]);

    /* What the first systemd unit then does: declare on its own socket, which nothing now refuses. */
    await run(runNodeServiceDeclare, n.root, declareArgs(n));
    expect(await bindingOf(n)).toBe(n.socketPath);

    /* Given back while that unit's declaration stands: refused by name, the unit's binding kept. */
    const refused = await onNode(n, () => taken.restore());
    expect(refused).toEqual([
      expect.stringContaining(`${SERVICE}: wire-service-binding-changed`),
    ]);
    expect(await bindingOf(n)).toBe(n.socketPath);
  } finally {
    released.listener.stop(true);
    n.listener.stop(true);
  }

  /* The ordinary failure: the unit took its declaration back as it stopped, and the predecessor listens again. */
  const m = await node();
  await m.writeProfile(POLICY);
  const again = await servedFromAReleaseSocket(m);
  try {
    const taken = await onNode(m, () =>
      withdrawPredecessorWireBindings({ stateRoot: again.stateRoot }),
    );
    expect(await onNode(m, () => taken.restore())).toEqual([]);
    expect(await bindingOf(m)).toBe(again.socketPath);
  } finally {
    again.listener.stop(true);
    m.listener.stop(true);
  }
});

test('a service bound outside this deployment’s release sockets is left where it is', async () => {
  const n = await node();
  await n.writeProfile(POLICY);
  try {
    await run(runNodeServiceDeclare, n.root, declareArgs(n));
    const before = await readFile(declaration(n), 'utf8');
    const taken = await onNode(n, () =>
      withdrawPredecessorWireBindings({
        stateRoot: path.join(n.root, 'another-deployment'),
      }),
    );
    expect(taken.services).toEqual([]);
    expect(await readFile(declaration(n), 'utf8')).toBe(before);
  } finally {
    n.listener.stop(true);
  }
});

test('a handoff with no node named, or on a node that serves no services, touches nothing', async () => {
  const n = await node();
  try {
    expect(
      (
        await supervisorHandoffWireNode.run(null, () =>
          withdrawPredecessorWireBindings({ stateRoot: absentPath(n.root, 'no-state') }),
        )
      ).services,
    ).toEqual([]);
    await n.writeProfile(undefined);
    expect(
      (await onNode(n, () => withdrawPredecessorWireBindings({ stateRoot: n.root })))
        .services,
    ).toEqual([]);
  } finally {
    n.listener.stop(true);
  }
});
