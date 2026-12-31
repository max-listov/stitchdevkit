export interface SemanticRule {
  id: string;
  severity: 'warning' | 'error';
  summary: string;
  hint: string;
}

/**
 * The one place a semantic rule exists.
 *
 * Rule names, severities, report validation and CLI texts derive from this
 * registry. Kept free of native parser imports so lightweight policy readers
 * and compiled single-file binaries can inspect declared rule coverage.
 */
export const SEMANTIC_RULES = [
  {
    id: 'domain-empty-default',
    severity: 'warning',
    summary: 'domain empty default candidate(s) (review only)',
    hint: 'Review whether this typed empty default hides required domain data.',
  },
  {
    id: 'silent-catch',
    severity: 'error',
    summary: 'silent catch(es)',
    hint: 'Handle, log or rethrow the error, or explain the expected best-effort outcome.',
  },
  {
    id: 'no-legacy-zod-api',
    severity: 'error',
    summary: 'deprecated Zod call(s)',
    hint: 'Use the current Zod v4 API.',
  },
  {
    id: 'no-runtime-namespace',
    severity: 'error',
    summary: 'runtime namespace(s)',
    hint: 'Use modules; ambient namespaces may contain only type declarations.',
  },
  {
    id: 'test-weakening-in-diff',
    severity: 'warning',
    summary: 'test weakening in diff (review only)',
    hint: 'Review added .skip/.todo/.only/.failing/.skipIf test calls, modifiers chosen at run time, and deleted or renamed-away test files in the working-tree diff.',
  },
  {
    id: 'diff-weakening-not-inspected',
    severity: 'warning',
    summary: 'diff weakening not inspected (review only)',
    hint: 'The diff weakening detector could not read this part of the diff; review it by hand.',
  },
  {
    id: 'filter-weakening-in-diff',
    severity: 'warning',
    summary: 'privacy/audit filter weakening in diff (review only)',
    hint: 'Review expanded allowlists/exemptions, newly deferred rules or removed patterns in privacy/content-audit rules.',
  },
  {
    id: 'strict-object-on-external-reader',
    severity: 'error',
    summary: 'strict Zod object(s) on external data reader',
    hint: 'Use z.object() or z.looseObject() on untrusted external payloads, or document // strict-external: <reason>.',
  },
  {
    id: 'unexplained-collector-fallback',
    severity: 'error',
    summary: 'unexplained empty fallback(s) in collector',
    hint: 'Surface collector failures instead of collapsing them into empty arrays/null without explanation.',
  },
  {
    id: 'name-alias',
    severity: 'error',
    summary: 'second name(s) for one binding',
    hint: 'Use the binding by its own name, or rename it where it is declared; keep a second name only with // alias: <reason>.',
  },
  {
    id: 'unused-export',
    severity: 'error',
    summary: 'export(s) no module imports and no package publishes',
    hint: 'Drop the export, and the declaration if nothing uses it; keep one only with // unused-export: <reason>.',
  },
  {
    id: 'shadowed-contract-type',
    severity: 'error',
    summary: 'type(s) declared again under a name a workspace dependency publishes',
    hint: 'Import the type from the workspace package that publishes it; keep a second one only with // shadowed-contract-type: <reason>.',
  },
  {
    id: 'locale-key-parity',
    severity: 'error',
    summary: 'locale file(s) whose keys differ from the catalog',
    hint: 'Give every locale of the catalog the same keys as its reference locale.',
  },
  {
    id: 'non-utc-release-version-zone',
    severity: 'error',
    summary: 'non-UTC calendar release version time zone(s)',
    hint: 'Use UTC (or omit timeZone, which defaults to UTC) for calendar versionStrategy and release-day helpers.',
  },
  {
    id: 'no-cjs-dirname-filename',
    severity: 'error',
    summary: 'CJS __dirname/__filename reference(s) in ESM source',
    hint: "Avoid CJS __dirname/__filename in ESM modules (bun build bakes absolute build paths); use import.meta.dir / import.meta.url or static import ... with { type: 'text' }, or document // cjs-dirname: <reason>.",
  },
  {
    id: 'load-on-demand-reason',
    severity: 'error',
    summary: 'loadOnDemand call(s) without a reason',
    hint: 'Import the module at the top of the file; load it late only with // load-on-demand: <reason>, on the call or once above the function or table that holds it.',
  },
  {
    id: 'unchecked-json-type',
    severity: 'error',
    summary: 'declared type(s) over unchecked JSON',
    hint: 'JSON.parse and response.json() return any: declare the value unknown and read it through a schema, or document // unchecked-json: <reason>.',
  },
  {
    id: 'forgotten-backticks',
    severity: 'error',
    summary: 'placeholder(s) of a visible name in an ordinary string',
    hint: 'Write the string in backticks; a placeholder meant as text needs // not-a-template: <reason>.',
  },
  {
    id: 'service-app-in-applications',
    severity: 'error',
    summary: 'app(s) of a background service in an Applications folder',
    hint: 'A service has no window but is listed as an app there: keep it in ~/.local/libexec, or document // service-app-place: <reason>.',
  },
  {
    id: 'program-folder-by-hand',
    severity: 'error',
    summary: 'folder(s) of the program put together by hand',
    hint: 'Take it from programFolders of stitchkit/program, so that the command and the service work with the same files; the folder of another program needs // program-folder: <reason>.',
  },
  {
    id: 'program-compiled-in-place',
    severity: 'error',
    summary: 'program(s) compiled in the working directory of the process',
    hint: 'Use buildBunProgram of stitchkit/service-host, or start the command in node_modules/.cache; another place needs // compiles-in: <reason>.',
  },
  {
    id: 'client-rights-by-hand',
    severity: 'error',
    summary: 'right(s) of other programs in a shape of their own',
    hint: 'Declare places, abilities and actions with defineAccess of stitchkit/local-service/contract, and ask createLocalAccessStore before each action.',
  },
  {
    id: 'swift-popover-by-hand',
    severity: 'error',
    summary: 'popover(s) placed by AppKit alone',
    hint: 'Show it with StitchPopover of stitchkit-macos, which keeps it on the screen, or explain the direct call with // popover-place: <reason>.',
  },
  {
    id: 'forgotten-assertion-await',
    severity: 'error',
    summary: 'asynchronous assertion(s) without await',
    hint: 'Await the assertion: since Bun 1.5 the lines below it run first.',
  },
  {
    id: 'endless-top-level-await',
    severity: 'error',
    summary: 'wait(s) without an end that nothing visible keeps alive',
    hint: 'Since Bun 1.5 the process ends there with code 13: hold it with a timer, or document // held-open: <reason>.',
  },
] satisfies readonly SemanticRule[];

export type SemanticRuleId = (typeof SEMANTIC_RULES)[number]['id'];
