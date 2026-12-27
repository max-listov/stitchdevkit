/**
 * Canonical AI provider boundary definitions shared by passport schema validation,
 * Biome `noRestrictedImports` materialisation, and GritQL policy plugins.
 *
 * Domain modules import only neutral capability contracts (`stitchkit/ai`,
 * `stitchkit/agent-runtime`, `stitchkit/voice`, `stitchkit/spend`) or the project's own
 * gateway port. Direct vendor SDKs, provider-specific leaves, raw provider HTTP URLs,
 * and model-name capability heuristics are confined to declared `rules.aiProviders.gatewayPaths`.
 */

/** Direct vendor AI/media SDK packages forbidden outside declared `gatewayPaths`. */
const AI_PROVIDER_VENDOR_PACKAGES: readonly string[] = [
  'openai',
  '@anthropic-ai/sdk',
  '@openrouter/*',
  '@ai-sdk/*',
  '@google/genai',
  '@google/generative-ai',
  '@mistralai/*',
  'groq-sdk',
  'cohere-ai',
  'elevenlabs',
  '@elevenlabs/*',
  'replicate',
  '@fal-ai/*',
];

/** Provider-specific StitchKit leaves forbidden outside declared `gatewayPaths`. */
const AI_PROVIDER_STITCHKIT_LEAVES: readonly string[] = [
  'stitchkit/ai/openrouter',
  'stitchkit/ai/openai',
  'stitchkit/ai/anthropic',
  'stitchkit/ai/elevenlabs',
  'stitchkit/ai/fal',
  'stitchkit/ai/replicate',
  'stitchkit/ai/deepgram',
  'stitchkit/ai/local',
  'stitchkit/agent-runtime/openrouter',
  'stitchkit/agent-runtime/openai',
  'stitchkit/agent-runtime/anthropic',
  'stitchkit/agent-runtime/ai-sdk',
  'stitchkit/voice/elevenlabs',
  'stitchkit/voice/deepgram',
];

/** Built-in AI provider API endpoints/hosts forbidden in raw URL literals outside `gatewayPaths`. */
const AI_PROVIDER_URL_PATTERNS: readonly string[] = [
  'openrouter.ai/api',
  'api.openai.com/v1',
  'api.anthropic.com/v1',
  'api.elevenlabs.io/v1',
  'api.replicate.com/v1',
  'fal.run',
  'generativelanguage.googleapis.com',
];

/** Biome file globs exempted when `rules.aiProviders.allowDirectInTests` is `true`. */
export const AI_PROVIDER_TEST_GLOBS: readonly string[] = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/*.test-support.*',
  '**/*.fixture.*',
  '**/__tests__/**',
  '**/test/**',
  '**/tests/**',
];

/** Full-string GritQL filename regex matching test and test-helper files when `allowDirectInTests` is `true`. */
export const AI_PROVIDER_TEST_FILENAME_REGEX =
  '.*(?:(?:^|/)(?:__tests__|tests?)/.*|\\.(?:test|spec|test-support|fixture)\\.[^./]+)$';

/**
 * Full-string case-insensitive GritQL regex matching string/template literal arguments that sniff
 * AI provider, model family, or capability tokens (rather than delimiter checks like `'/'` or `'<'`,
 * billing suffixes like `'-free'`, or neutral UI labels like `'Default'`).
 */
export const AI_PROVIDER_MODEL_HEURISTIC_ARG_REGEX =
  '(?i)^[\'\\"`](?:.*[^a-z0-9])?(?:(?:openai|openrouter|anthropic|elevenlabs|mistral|cohere|deepseek|groq|replicate|deepgram|perplexity|gpt|claude|sonnet|opus|haiku|gemini|llama|qwen|grok|whisper|dall-?e|flux|sora|veo|kling|imagen|codex)(?:[^a-z].*)?|(?:tts|stt|reasoning|thinking|vision|realtime|transcribe|embeddings?|embed|mini|pro|flash|nano|turbo|instruct|o1|o3|o4)(?:[^a-z0-9].*)?)[\'\\"`]$';

export const AI_PROVIDER_IMPORT_MESSAGE =
  'Import AI provider SDKs and provider-specific leaves only inside declared rules.aiProviders.gatewayPaths; domain modules must depend on narrow capability ports (stitchkit/ai, stitchkit/agent-runtime, stitchkit/voice, stitchkit/spend).';

/**
 * Normalize one declared `rules.aiProviders.gatewayPaths` entry (`src/ai/**` or `src/ai`) into
 * a repository-relative path without wildcards, refusing root/global globs or traversal that
 * would silently exempt the whole repository.
 */
export function normalizeAiGatewayPath(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/^\.\//u, '')
    .replace(/(?:\/\*\*|\/\*|\/)+$/u, '');
  if (trimmed === '' || trimmed === '.' || trimmed.startsWith('/')) return null;
  if (/[*?[\]{}]/u.test(trimmed)) return null;
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
    return null;
  return trimmed;
}

/**
 * Normalize one `extraProviderUrls` host/path entry, stripping an optional `https?://` scheme and
 * trailing slash, and refusing empty/wildcard patterns that could match arbitrary URLs.
 */
export function normalizeAiProviderUrlPattern(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\//iu, '')
    .replace(/\/+$/u, '');
  if (cleaned === '' || /\s/u.test(cleaned)) return null;
  if (!/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:\/[A-Za-z0-9._~/-]*)?$/u.test(cleaned))
    return null;
  return cleaned.toLowerCase();
}

/** Normalized, deduplicated, sorted gateway paths for a declared `rules.aiProviders` policy. */
export function normalizedAiGatewayPaths(gatewayPaths: readonly string[]): string[] {
  const normalized = gatewayPaths
    .map(normalizeAiGatewayPath)
    .filter((entry): entry is string => entry !== null);
  return [...new Set(normalized)].sort();
}

/** Biome `noRestrictedImports` pattern globs for one package specifier (e.g. `openai` or `@ai-sdk/*`). */
function packageSpecifierGlobs(specifier: string): string[] {
  const cleaned = specifier.trim().replace(/\/\*\*$/u, '');
  return [cleaned, `${cleaned}/**`];
}

/** Full deduplicated list of Biome `noRestrictedImports` globs for AI providers. */
export function aiProviderRestrictedGlobs(
  extraPackages: readonly string[] = [],
): string[] {
  const specs = [
    ...AI_PROVIDER_VENDOR_PACKAGES,
    ...AI_PROVIDER_STITCHKIT_LEAVES,
    ...extraPackages,
  ];
  return [...new Set(specs.flatMap(packageSpecifierGlobs))];
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** GritQL regex alternation matching `require(...)` specifiers for all restricted AI packages. */
export function aiProviderRequireRegex(extraPackages: readonly string[] = []): string {
  const specs = [
    ...new Set([
      ...AI_PROVIDER_VENDOR_PACKAGES,
      ...AI_PROVIDER_STITCHKIT_LEAVES,
      ...extraPackages.map((item) => item.trim().replace(/\/\*\*$/u, '')),
    ]),
  ];
  return specs
    .map((spec) =>
      spec.endsWith('/*')
        ? `${escapeForRegex(spec.slice(0, -1))}[^/'\\"]+(?:/[^'\\"]*)?`
        : `${escapeForRegex(spec)}(?:/[^'\\"]*)?`,
    )
    .join('|');
}

/** GritQL regex alternation matching raw AI provider URL hosts/paths. */
export function aiProviderUrlRegex(extraProviderUrls: readonly string[] = []): string {
  const normalizedExtras = extraProviderUrls
    .map(normalizeAiProviderUrlPattern)
    .filter((entry): entry is string => entry !== null);
  const all = [...new Set([...AI_PROVIDER_URL_PATTERNS, ...normalizedExtras])];
  return all.map(escapeForRegex).join('|');
}
