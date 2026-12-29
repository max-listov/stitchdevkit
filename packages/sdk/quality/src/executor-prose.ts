/**
 * The executor line a task used to carry, split into the fields it always was.
 *
 * A signature was three facts written as one string — harness, model, and where
 * the work ran — and every reader that wanted one of them parsed the prose back
 * apart. That parse is what made two spellings of one address possible at all,
 * so it needed a check of its own to find them; named as fields, the drift
 * cannot occur and the check has nothing left to do.
 *
 * This module is the migration and nothing else. It converts what was written
 * into what should have been written, and it is deliberately not an identity
 * heuristic that lives on: once a corpus is converted, the only signatures left
 * are the ones this could not split, and those stay as they are.
 */

/** The separator the corpus uses between the three facts. */
const SEPARATOR = ' · ';

type SplitExecutor = {
  harness: string;
  model?: string;
  address?: string;
  title?: string;
};

/**
 * Whether a third part routes to something or merely names it for a person.
 *
 * A routing address is a word and a colon-joined key — the router's own name
 * and the key inside its address space. A human name is what a person typed to
 * find a task in a sidebar, and it is not an address however much it looks like
 * a label: five hundred and thirty-eight records carry one where an address
 * belongs, and calling them addresses would make them collide across machines.
 */
const KEY_SOURCE = String.raw`[A-Za-z0-9][\w.-]*(?::[\w./-]+)+(?:#[a-z][a-z0-9]{7})?`;
const KEY = new RegExp(`^${KEY_SOURCE}$`);
/**
 * A third part that routes, with the two decorations written around it.
 *
 * The router's name may precede the key and the machine may follow it in
 * parentheses, and neither adds routing: the key already selects one endpoint
 * inside one router's address space. Both decorations were handled — the
 * leading word here, the trailing one in the quoted branch below — but only the
 * quoted branch tolerated the trailing form, and this pattern was anchored to
 * the end of the string. So a signature that wrote its address plainly and then
 * named the machine matched neither branch, and a live, routable address was
 * kept as a human name: sixty records across one fleet holding an address
 * nothing could reach, which is the one connection these fields were introduced
 * to buy. Not a lost fact this time but an unusable one, which is why the
 * regression that guards the loss did not see it.
 *
 * A part carrying no key still matches nothing here and is kept verbatim.
 */
const ADDRESS = new RegExp(`^(?:\\S+ )?(${KEY_SOURCE})(?: \\([^)]+\\))?$`);
const QUOTED_NAME = /^(?:\S+ )?[«`"](.+?)[»`"](?: \(([^)]+)\))?$/;

/**
 * Split one written signature, writing only what the string actually holds.
 *
 * Four outcomes and no fifth: an address, a human name, harness and model
 * alone, or nothing this may honestly do. A missing part is never filled in —
 * an invented harness is the same defect as an invented hour — so a line that
 * yields fewer than two parts is returned as `null` and left exactly as it was.
 */
export function splitExecutorProse(written: string): SplitExecutor | null {
  const parts = written
    .split(SEPARATOR)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const [harness, model, endpoint] = parts;
  if (parts.length < 2 || harness === undefined || model === undefined) return null;
  /*
   * A name standing where a model belongs.
   *
   * A model is never written in quotation marks, so a quoted second part is
   * somebody's name read positionally — and positionally it became
   * `model: <a task's name>` with no `title` at all, a field filled
   * confidently with the wrong fact and no way left to reach whoever did the
   * work. Thirty-three such records in one corpus.
   *
   * The quoting is the whole signal. What the words say is not usable: which
   * word means «a task» differs by corpus and by language, and the set of model
   * names grows every month — a guess against either writes the same wrong fact
   * with more ceremony. And where a second name follows, this converts nothing:
   * only one of the two can be the executor's, and choosing is not a repair.
   */
  const namedModel = QUOTED_NAME.exec(model);
  const modelName = namedModel?.[1];
  if (modelName !== undefined && !KEY.test(modelName)) {
    if (endpoint !== undefined) return null;
    const host = namedModel?.[2];
    return { harness, title: host === undefined ? modelName : `${modelName} (${host})` };
  }
  if (parts.length > 3 || endpoint === undefined) {
    return parts.length > 3 ? null : { harness, model };
  }
  /*
   * The router's own name is decoration and is dropped. It is the part that
   * drifted — one router written two ways is one address written twice — and
   * it says nothing the key does not: the key is already qualified by the
   * machine it names, and which harness ran there is a field of its own. A
   * native address that carries no router word is itself already the key.
   */
  const key = ADDRESS.exec(endpoint)?.[1];
  if (key !== undefined) return { harness, model, address: key };
  const named = QUOTED_NAME.exec(endpoint);
  if (named?.[1]) {
    const host = named[2];
    /* A quoted key is an address wearing the old decoration, not a name. */
    if (KEY.test(named[1])) return { harness, model, address: named[1] };
    return {
      harness,
      model,
      title: host === undefined ? named[1] : `${named[1]} (${host})`,
    };
  }
  /*
   * A third part that is neither an address nor a quoted name is still
   * something the author wrote, and it is kept as the human name it is.
   *
   * Dropping it was the first version of this function and it was wrong in the
   * mirror image of inventing: `Codex · GPT-5 · Desk - Reports` names a
   * Codex session by its title, and the split kept the harness and the model and threw the
   * session away. «Do not add what the string does not say» is not «you may
   * lose what it does say» — a fact written by an author outranks a shape this
   * parser hoped for.
   */
  return { harness, model, title: endpoint };
}
