import { describe, expect, it } from 'vitest';
import { extractIssueReferences, issueNumberFromBranch } from '../../src/issue-refs.ts';

describe('extractIssueReferences', () => {
  it('extracts local and cross-repo refs and detects closing keywords', () => {
    const refs = extractIssueReferences(
      'Fix crash. Fixes #42 and references other/repo#7, plus plain #99. Close coreseekdev/.kaogong#3: ok',
    );
    expect(refs.find((r) => r.number === 42)?.closing).toBe(true);
    expect(refs.find((r) => r.number === 7)).toMatchObject({
      owner: 'other',
      repo: 'repo',
      closing: false,
    });
    expect(refs.find((r) => r.number === 99)?.closing).toBe(false);
    expect(refs.find((r) => r.number === 3)).toMatchObject({
      owner: 'coreseekdev',
      repo: '.kaogong',
      closing: true,
    });
  });

  it('dedupes refs and avoids matching embedded hash fragments inside words', () => {
    const refs = extractIssueReferences('refs #5 and fixes #5, token abc#123');
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ number: 5, closing: true });
  });

  it('returns empty for empty or non-matching text', () => {
    expect(extractIssueReferences('')).toEqual([]);
    expect(extractIssueReferences('no numbers here')).toEqual([]);
  });
});

describe('issueNumberFromBranch', () => {
  it('extracts numbers from conventional branch prefixes', () => {
    expect(issueNumberFromBranch('feat/42-login')).toBe(42);
    expect(issueNumberFromBranch('fix/issue-1087-timeout')).toBe(1087);
    expect(issueNumberFromBranch('agent/17')).toBe(17);
    expect(issueNumberFromBranch('main')).toBeUndefined();
  });
});
