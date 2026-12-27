import { servedDirectoryUrl } from '../../contract/static-site.ts';
import { NGINX_COMBINED_FORMAT } from '../route-logs/nginx-log-format.ts';
import {
  type NginxDirective,
  nginxDescendants,
  parseEffectiveNginxConfig,
} from './nginx-grammar.ts';

interface EffectiveNginxLog {
  file: string;
  format: string;
  condition: string | null;
  options: string[];
}
interface EffectiveNginxLogContext {
  context: string;
  access: EffectiveNginxLog[];
  error: Array<{ file: string; level: string }>;
  unresolved: string[];
}
/** The `root` that applies inside a location: its own, or the server's when it names none. */
export function effectiveLocationRoot(
  server: readonly NginxDirective[],
  location: NginxDirective,
): string | null {
  const own = (location.children ?? []).filter((one) => one.name === 'root');
  const inherited = server.filter((one) => one.name === 'root');
  const root = own.length > 0 ? own : inherited;
  return root.length === 1 ? (root[0]?.args.join(' ') ?? null) : null;
}

function servedDirectories(body: readonly NginxDirective[]): string[] {
  const served = new Set<string>();
  for (const location of body.filter((one) => one.name === 'location')) {
    if (!(location.children ?? []).some((one) => one.name === 'try_files')) continue;
    const root = effectiveLocationRoot(body, location);
    if (root !== null) served.add(servedDirectoryUrl(root));
  }
  return [...served].sort();
}

/** What a server answers from: the upstreams it proxies to and the directories it serves. */
export function serverDestinations(server: {
  upstreams: readonly string[];
  served: readonly string[];
}): string[] {
  return [...server.upstreams, ...server.served];
}

export interface EffectiveNginxServer {
  file: string;
  domains: string[];
  listeners: Array<{ port: number; tls: boolean }>;
  upstreams: string[];
  /**
   * The directories this server serves files from, as `file://` URLs: the `root` that applies in
   * every location that also resolves the request to a file itself (`try_files`), its own or the
   * server's. A `root` alone, as the node's challenge location carries, hands a directory to no
   * page and is not one of them. Read only for a route that declares files: a proxied server may
   * hold such a location for its own reasons, and it is not what that route leads to.
   */
  served: string[];
  logging: EffectiveNginxLogContext[];
  directives: NginxDirective[];
  certificateFiles: string[];
  keyFiles: string[];
  configurationUnresolved: string[];
  unresolved: string[];
}

function listeners(directives: NginxDirective[]) {
  const result: Array<{ port: number; tls: boolean }> = [];
  for (const directive of directives.filter((entry) => entry.name === 'listen')) {
    const endpoint = directive.args[0];
    const portText = endpoint ? /(?:^|:)(\d+)$/.exec(endpoint)?.[1] : undefined;
    if (!portText) continue;
    const port = Number(portText);
    if (port < 1 || port > 65_535) continue;
    const tls = directive.args.includes('ssl');
    if (!result.some((entry) => entry.port === port && entry.tls === tls))
      result.push({ port, tls });
  }
  return result.sort((a, b) => a.port - b.port || Number(a.tls) - Number(b.tls));
}

function certificateReferences(
  directives: NginxDirective[],
  name: string,
  inherited: string[],
): string[] {
  const declared = directives.filter((one) => one.name === name);
  return declared.length ? declared.flatMap((one) => one.args) : inherited;
}

function loggingContext(
  directives: NginxDirective[],
  inherited: EffectiveNginxLogContext,
  context: string,
): EffectiveNginxLogContext {
  const accessDirectives = directives.filter((entry) => entry.name === 'access_log');
  const errorDirectives = directives.filter((entry) => entry.name === 'error_log');
  const unresolved = [...inherited.unresolved];
  const access =
    accessDirectives.length === 0
      ? inherited.access
      : accessDirectives.flatMap((entry) => {
          const file = entry.args[0];
          if (!file) {
            unresolved.push(`access_log missing destination: ${context}`);
            return [];
          }
          if (file === 'off') {
            if (accessDirectives.length !== 1 || entry.args.length !== 1)
              unresolved.push(`ambiguous access_log off: ${context}`);
            return [];
          }
          if (file.includes('$')) unresolved.push(`dynamic access_log: ${context}`);
          const condition =
            entry.args.find((arg) => arg.startsWith('if='))?.slice(3) ?? null;
          const hasFormat = !!entry.args[1] && !entry.args[1].includes('=');
          const format = hasFormat ? (entry.args[1] ?? 'combined') : 'combined';
          return [
            { file, format, condition, options: entry.args.slice(hasFormat ? 2 : 1) },
          ];
        });
  const error =
    errorDirectives.length === 0
      ? inherited.error
      : errorDirectives.flatMap((entry) => {
          const file = entry.args[0];
          if (!file) {
            unresolved.push(`error_log missing destination: ${context}`);
            return [];
          }
          if (file.includes('$')) unresolved.push(`dynamic error_log: ${context}`);
          return [{ file, level: entry.args[1] ?? 'error' }];
        });
  return { context, access, error, unresolved };
}

/** The `log_format` of each name the configuration declares, its parts joined as nginx joins them. */
export function effectiveNginxLogFormats(text: string): ReadonlyMap<string, string> {
  const { directives } = parseEffectiveNginxConfig(text);
  return new Map([
    ['combined', NGINX_COMBINED_FORMAT],
    ...nginxDescendants(directives, 'log_format').flatMap(
      ({ args: [name, ...parts] }): [string, string][] =>
        name === undefined
          ? []
          : [[name, parts.filter((part) => !part.startsWith('escape=')).join('')]],
    ),
  ]);
}

/** Resolves inheritance per final location, including named/internal redirect destinations. */
export function effectiveNginxServers(
  text: string,
  closure?: { file: string; contents: string },
): EffectiveNginxServer[] {
  const tree = parseEffectiveNginxConfig(text, closure);
  const servers: EffectiveNginxServer[] = [];
  const empty: EffectiveNginxLogContext = {
    context: 'main',
    access: [],
    error: [],
    unresolved: tree.unresolved,
  };
  const walk = (
    directives: NginxDirective[],
    inherited: EffectiveNginxLogContext,
    context: string,
    inheritedCertificates: { certificateFiles: string[]; keyFiles: string[] },
  ) => {
    const current = loggingContext(directives, inherited, context);
    const certificates = {
      certificateFiles: certificateReferences(
        directives,
        'ssl_certificate',
        inheritedCertificates.certificateFiles,
      ),
      keyFiles: certificateReferences(
        directives,
        'ssl_certificate_key',
        inheritedCertificates.keyFiles,
      ),
    };
    for (const entry of directives) {
      if (!entry.children) continue;
      if (entry.name !== 'server') {
        if (entry.name === 'http')
          walk(entry.children, current, `${context}/http`, certificates);
        continue;
      }
      const body = entry.children;
      const domains = [
        ...new Set(
          body
            .filter((child) => child.name === 'server_name')
            .flatMap((child) => child.args),
        ),
      ]
        .filter((value) => value !== '_')
        .sort();
      const base = loggingContext(body, current, `server:${domains.join(',')}`);
      const logging = [base];
      const locations = (
        children: NginxDirective[],
        parent: EffectiveNginxLogContext,
      ) => {
        for (const child of children) {
          if (!child.children) continue;
          if (
            child.name === 'location' ||
            child.name === 'limit_except' ||
            child.name === 'if'
          ) {
            const resolved = loggingContext(
              child.children,
              parent,
              `${parent.context}/${child.name}:${child.args.join(' ')}`,
            );
            if (
              child.name !== 'location' &&
              child.children.some((directive) =>
                ['access_log', 'error_log'].includes(directive.name),
              )
            ) {
              resolved.unresolved.push(
                `conditional logging context: ${resolved.context}`,
              );
            }
            logging.push(resolved);
            locations(child.children, resolved);
          }
        }
      };
      locations(body, base);
      servers.push({
        file: entry.file,
        domains,
        listeners: listeners(body),
        upstreams: [
          ...new Set(
            nginxDescendants(body, 'proxy_pass').map((directive) =>
              directive.args.join(' '),
            ),
          ),
        ].sort(),
        served: servedDirectories(body),
        logging,
        directives: body,
        certificateFiles: certificateReferences(
          body,
          'ssl_certificate',
          certificates.certificateFiles,
        ),
        keyFiles: certificateReferences(
          body,
          'ssl_certificate_key',
          certificates.keyFiles,
        ),
        configurationUnresolved: tree.unresolved,
        unresolved: [...new Set(logging.flatMap((item) => item.unresolved))],
      });
    }
  };
  walk(tree.directives, empty, 'main', { certificateFiles: [], keyFiles: [] });
  return servers;
}
