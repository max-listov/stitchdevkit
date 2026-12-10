import { ReleaseRefusal } from './release-refusal.ts';

/**
 * Where a declaration of an earlier DevKit wrote a fact of the machine it deploys to.
 *
 * These keys are answered by the node now, and a schema refuses them as keys it does not know —
 * one layer at a time, with nothing said about where they went. A consumer updating meets this
 * first, so every such key of the declaration is named at once, with what replaces it, before any
 * schema reads it.
 */
const PROJECT_FACTS = [
  'sshHost',
  'repositoryRoot',
  'runtimeRoot',
  'environmentFile',
  'deploymentReaders',
];

const FACT_PATHS = {
  project: [...PROJECT_FACTS.map((key) => [key]), ['productRelease', 'registryFile']],
  application: [
    ['application', 'runtime', 'runtimeRoot'],
    ['application', 'runtime', 'environmentFile'],
    ...PROJECT_FACTS.map((key) => ['project', key]),
    ['project', 'productRelease', 'registryFile'],
  ],
  site: [
    ...PROJECT_FACTS.map((key) => ['project', key]),
    ['project', 'productRelease', 'registryFile'],
  ],
} satisfies Record<string, readonly (readonly string[])[]>;

function holds(value: unknown, keys: readonly string[]): boolean {
  let at: unknown = value;
  for (const key of keys) {
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, key)) return false;
    at = Reflect.get(at, key);
  }
  return true;
}

/** Refuses a declaration that still writes a node's facts, naming each one and its replacement. */
export function refuseNodeFactsInDeclaration(
  declaration: unknown,
  shape: keyof typeof FACT_PATHS,
): void {
  const found = FACT_PATHS[shape]
    .filter((keys) => holds(declaration, keys))
    .map((keys) => keys.join('.'));
  if (found.length === 0) return;
  const readers = found.some((name) => name.endsWith('deploymentReaders'))
    ? ' The web server that reads the files a deployment serves is named once in that profile ("webServer": { "user": "www-data" } on Debian), and the node gives it to each deployment whose files it serves.'
    : '';
  throw new ReleaseRefusal(
    'node-fact-in-declaration',
    `${found.join(', ')} ${found.length === 1 ? 'is a fact' : 'are facts'} of the node the deployment runs on, which that node answers itself; delete ${found.length === 1 ? 'it' : 'them'} from the declaration. Bind the deployment to its node once on the release machine (devkit bind <environment> --node <ssh alias>); the node places its roots and environment file by its own profile (devkit node-policy write --file node-profile.json there), and a deployment it already runs keeps the ones it runs with.${readers}`,
  );
}
