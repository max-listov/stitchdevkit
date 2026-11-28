import { appendFile, readFile } from 'node:fs/promises';
import {
  issueDeploymentDatabase,
  releaseDeploymentDatabase,
} from '../../src/deployment/database.ts';

/**
 * One process asking the node for a database, so that a race can be a race.
 *
 * Two promises started in one event loop are not two writers: they share a
 * process, so the very thing under test — a lock that has to survive a second
 * process, and a pid whose liveness decides whether an intent is abandoned —
 * is the thing they cannot exercise. Each of these is a real process with a
 * real pid, started in parallel by the test, and the marker file it appends to
 * is what makes "how many times was the capability called" a countable fact
 * rather than an inference.
 *
 * The pause inside the capability is deliberate and is the whole point: it
 * widens the window between recording the intent and settling it to something
 * a scheduler cannot close by accident.
 */
const [mode, stateRoot, identityFile, markerFile, pauseMs] = process.argv.slice(2);
if (!mode || !stateRoot || !identityFile || !markerFile) {
  throw new Error(
    'usage: worker <mode> <stateRoot> <identityFile> <markerFile> [pauseMs]',
  );
}
const identity = JSON.parse(await readFile(identityFile, 'utf8'));
const pause = Number(pauseMs ?? '150');
const markers = markerFile;

async function mark(what: string): Promise<void> {
  await appendFile(markers, `${what} ${process.pid}\n`);
}

if (mode === 'issue' || mode === 'issue-forever') {
  const outcome = await issueDeploymentDatabase({
    stateRoot,
    identity,
    environmentNames: ['DATABASE_URL'],
    async provision(context) {
      await mark('provision');
      /*
       * `issue-forever` never comes back: it exists so the test can kill a
       * process that is holding an unfinished intent, which is the state a
       * registry without intents cannot tell from a finished one.
       */
      // sleeps: the held issue the test kills a process inside; the pause is the fixture parameter.
      await Bun.sleep(mode === 'issue-forever' ? 600_000 : pause);
      return { DATABASE_URL: `postgres:///preview_${context.identity.environment}` };
    },
  });
  console.log(JSON.stringify(outcome));
} else {
  const outcome = await releaseDeploymentDatabase({
    stateRoot,
    identity,
    async release() {
      await mark('drop');
      // sleeps: the held release of the capability; the pause is the fixture parameter.
      await Bun.sleep(pause);
    },
  });
  console.log(JSON.stringify(outcome));
}
