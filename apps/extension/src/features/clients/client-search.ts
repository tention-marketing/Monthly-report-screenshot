import type { ClientSetupSummary } from "@tention/report-schema";

/**
 * Clients-list search: UI filtering only, over the list already loaded (no API request per keystroke). Matching is
 * case-insensitive, accent-insensitive, partial, and tolerant of surrounding/repeated whitespace and punctuation
 * ("bling" and "blingd" → "Bling'd Up", "chrome horse llc" → "Chrome Horse, LLC"). It searches the client's display
 * name and, when different, its verified Klaviyo account name — never internal IDs.
 */
const fold = (value: string) => value.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLocaleLowerCase().replace(/\s+/g, " ").trim();
const bare = (value: string) => value.replace(/[^\p{L}\p{N}]+/gu, "");

export function clientSearchFields(summary: Pick<ClientSetupSummary, "name" | "setup">): string[] {
  const account = summary.setup.businessReview?.accountLabel ?? null;
  return account && fold(account) !== fold(summary.name) ? [summary.name, account] : [summary.name];
}

export function matchesClientSearch(summary: Pick<ClientSetupSummary, "name" | "setup">, query: string): boolean {
  const needle = fold(query);
  if (!needle) return true;
  const bareNeedle = bare(needle);
  return clientSearchFields(summary).some((field) => {
    const haystack = fold(field);
    return haystack.includes(needle) || (bareNeedle.length > 0 && bare(haystack).includes(bareNeedle));
  });
}

export function filterClients<T extends Pick<ClientSetupSummary, "name" | "setup">>(clients: readonly T[], query: string): T[] {
  return fold(query) ? clients.filter((client) => matchesClientSearch(client, query)) : [...clients];
}
