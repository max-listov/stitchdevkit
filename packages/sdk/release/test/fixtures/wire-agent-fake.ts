import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type {
  WireAgentDeclarations,
  WireAgentReader,
} from '../../src/node/service/wire-agent-state.ts';

/**
 * The node's wire agent as a perfect reader of the node configuration: every declaration the
 * configuration lists is loaded, except those a test says the agent refused, keyed by service name.
 */
export function fakeWireAgent(input: {
  configFile: string;
  refused?: ReadonlyMap<string, string>;
}): WireAgentReader {
  return async () => {
    const config = z
      .looseObject({ services: z.looseObject({ descriptors: z.array(z.string()) }) })
      .parse(JSON.parse(await readFile(input.configFile, 'utf8')));
    const descriptors: WireAgentDeclarations['descriptors'] =
      config.services.descriptors.map((file) => {
        const detail = input.refused?.get(path.basename(file, '.json')) ?? null;
        return {
          path: file,
          state: detail === null ? 'loaded' : 'invalid',
          service: null,
          callers: 0,
          detail,
        };
      });
    return { descriptors, refused: [], lanes: [] };
  };
}
