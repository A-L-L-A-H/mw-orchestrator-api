import type { MagpieBundle, MagpieProvider } from '@moonwitness/ai-routing';

/**
 * Maps the parts of a Magpie backup that MoonWitness can use into reviewable catalog rows.
 *
 * This is a pure projection: no database, no network, no key material. Every row is disabled —
 * an import stages a review, it does not quietly redirect live prompts. What is left out is named
 * in the warnings, so an operator can see which parts of their backup did not cross over.
 */
export interface MagpieImportRow {
  readonly code: string;
  readonly label: string;
  readonly retention: 'third_party';
  readonly endpoint_host: string;
  readonly endpoint_port: number;
  readonly endpoint_path: string;
  readonly dialect: 'openai';
  readonly model: string | null;
  readonly priority: number;
  readonly cost_per_request: number;
  readonly secret_ref: string | null;
  readonly secret_vault_path: string | null;
  readonly enabled: false;
  readonly review_notes: string;
}

export interface MagpieImportPlan {
  readonly rows: readonly MagpieImportRow[];
  readonly keys: Readonly<Record<string, string>>;
  readonly groups: readonly { readonly id: string; readonly members: readonly string[] }[];
  readonly warnings: readonly string[];
  readonly skipped: readonly string[];
}

const CODE_PATTERN = /^[a-z][a-z0-9_]{1,39}$/u;

/** MoonWitness only speaks the OpenAI chat-completions shape today. */
function catalogCode(id: string): string {
  return id
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 40);
}

/** Picks the first usable base URL from the four a Magpie provider may carry. */
function endpoint(provider: MagpieProvider): URL | null {
  for (const value of [provider.chat, provider.responses, provider.anthropic, provider.gemini]) {
    if (typeof value !== 'string' || value.length === 0) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
      if (url.username !== '' || url.password !== '') continue;
      return url;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Projects one bundle onto catalog rows.
 *
 * A provider with no usable URL cannot be routed and is skipped rather than written as a row an
 * operator would have to delete before the catalog is usable.
 */
export function planMagpieImport(bundle: MagpieBundle): MagpieImportPlan {
  const warnings: string[] = [];
  const skipped: string[] = [];
  const providers = bundle.providers ?? [];
  const order = bundle.order ?? [];
  const rows: MagpieImportRow[] = [];
  const keys: Record<string, string> = {};
  const seen = new Set<string>();

  for (const [index, provider] of providers.entries()) {
    const code = catalogCode(provider.id);
    if (!CODE_PATTERN.test(code)) {
      skipped.push(`provider ${provider.id}: id cannot be used as a catalog code`);
      continue;
    }
    if (seen.has(code)) {
      skipped.push(`provider ${provider.id}: duplicate code ${code}`);
      continue;
    }
    const url = endpoint(provider);
    if (url === null) {
      skipped.push(`provider ${provider.id}: no usable chat, responses, anthropic or gemini URL`);
      continue;
    }
    seen.add(code);

    const position = order.indexOf(provider.id);
    const priority = position >= 0 ? position * 10 + 10 : (index + 1) * 100;
    const key =
      provider.key ??
      provider.keys?.find(
        (entry): entry is { key: string } =>
          'key' in (entry as Record<string, unknown>) &&
          typeof (entry as Record<string, unknown>).key === 'string'
      )?.key;
    if (key) keys[code] = key;
    if (provider.chat === undefined && provider.responses !== undefined) {
      warnings.push(
        `provider ${provider.id}: only a Responses base URL was found; MoonWitness speaks the OpenAI chat-completions shape and may need the endpoint changed`
      );
    }
    if (provider.anthropic !== undefined || provider.gemini !== undefined) {
      warnings.push(
        `provider ${provider.id}: Anthropic/Gemini base URL was not imported; only the OpenAI-compatible endpoint is used`
      );
    }
    if (provider.off === true) {
      warnings.push(`provider ${provider.id}: was off in Magpie; stays disabled in MoonWitness`);
    }

    rows.push({
      code,
      label: provider.name ?? provider.id,
      retention: 'third_party',
      endpoint_host: url.hostname,
      endpoint_port: url.port === '' ? (url.protocol === 'http:' ? 80 : 443) : Number(url.port),
      endpoint_path: url.pathname === '' ? '/' : url.pathname,
      dialect: 'openai',
      model: provider.models?.[0] ?? null,
      priority,
      cost_per_request: 0,
      secret_ref: key === undefined ? null : `MW_AI_SECRET_MAGPIE_${code.toUpperCase()}`,
      secret_vault_path: null,
      enabled: false,
      review_notes: `Imported from Magpie backup: ${provider.id}. Review endpoint, dialect and model before enabling.`,
    });
  }

  const groups = (bundle.groups ?? []).map((group): { id: string; members: readonly string[] } => {
    if (typeof group !== 'object' || group === null) return { id: '', members: [] };
    return { id: group.id, members: [...(group.members ?? [])] as readonly string[] };
  });
  if (groups.length > 0) {
    warnings.push(
      `${groups.length} Magpie routing group(s) were staged as plan data; MoonWitness has no group entity yet`
    );
  }

  // These parts of a Magpie backup have no MoonWitness counterpart in this release. Naming them
  // per section is what makes the import honest instead of silently discarding user data.
  for (const [field, label] of [
    ['signIns', 'sign-ins'],
    ['usage', 'usage history'],
    ['memory', 'memory'],
    ['agentFiles', 'agent files'],
  ] as const) {
    if (bundle[field] !== undefined) skipped.push(`${label}: not supported by MoonWitness`);
  }
  if (bundle.library !== undefined) {
    skipped.push('library (instructions, MCP, skills, subagents): not supported by MoonWitness');
  }

  return { rows, keys, groups, warnings, skipped };
}
