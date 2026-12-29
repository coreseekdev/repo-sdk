export interface IssueReference {
  owner?: string;
  repo?: string;
  number: number;
  closing: boolean;
  raw: string;
}

const CLOSING_KEYWORDS = /^(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)$/i;

/**
 * Extracts issue references (`#12` or `owner/repo#12`) from commit messages or branch text and
 * marks references preceded by closing keywords (`fixes #12`, `close owner/repo#12`, …) as `closing`.
 * Pure text parsing — no API calls, so branch/commit → issue linking works across providers.
 */
export function extractIssueReferences(text: string): IssueReference[] {
  const out = new Map<string, IssueReference>();
  if (!text) return [];
  const re = /(?:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+))?#(\d+)/g;
  for (const m of text.matchAll(re)) {
    const raw = m[0];
    const start = m.index ?? 0;
    if (start > 0) {
      const prev = text[start - 1]!;
      if (/[A-Za-z0-9_/]/.test(prev)) continue;
    }
    const numStr = m[3]!;
    if (numStr.length > 9) continue;
    const number = Number(numStr);
    if (!Number.isInteger(number) || number <= 0) continue;
    const owner = m[1];
    const repo = m[2];
    const prefix = text.slice(Math.max(0, start - 24), start);
    const wordMatch = prefix.match(/([A-Za-z]+)[:\s]+$/);
    const closing = wordMatch ? CLOSING_KEYWORDS.test(wordMatch[1]!) : false;
    const key = `${owner ?? ''}/${repo ?? ''}#${number}`;
    const existing = out.get(key);
    if (existing) {
      existing.closing = existing.closing || closing;
    } else {
      out.set(key, {
        ...(owner !== undefined ? { owner } : {}),
        ...(repo !== undefined ? { repo } : {}),
        number,
        closing,
        raw,
      });
    }
  }
  return [...out.values()];
}

/**
 * Extracts a leading issue number from conventional task branch names such as
 * `feat/42-login`, `fix/issue-42` or `agent/42-slug`. Returns undefined for non-matching names.
 */
export function issueNumberFromBranch(branchName: string): number | undefined {
  const m = branchName.match(/(?:^|\/)(?:issue[-_])?(\d{1,9})(?:[-_/]|$)/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}
