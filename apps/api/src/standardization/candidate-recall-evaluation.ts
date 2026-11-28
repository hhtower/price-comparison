import type { CandidateSearchQuery, CandidateSearchResult } from './candidate-index.js';

export interface CandidateRecallCase {
  readonly id: string;
  readonly query: CandidateSearchQuery;
  readonly expectedId: string;
  readonly weight?: number;
}

/** Reviewed target coverage only; unlabelled alternatives are not false positives. */
export function evaluateCandidateRecall(
  index: { search(query: CandidateSearchQuery): CandidateSearchResult },
  cases: readonly CandidateRecallCase[],
) {
  const ids = new Set<string>();
  for (const row of cases) {
    if (ids.has(row.id)) throw new Error(`duplicate recall case: ${row.id}`);
    ids.add(row.id);
    if (!Number.isSafeInteger(row.weight ?? 1) || (row.weight ?? 1) < 1) {
      throw new RangeError('recall case weight must be a positive integer');
    }
  }
  let total = 0;
  let recalled = 0;
  let top1 = 0;
  let top5 = 0;
  let reciprocalRank = 0;
  const rows = cases.map(row => {
    const result = index.search(row.query);
    const weight = row.weight ?? 1;
    const candidateIds = result.candidates.map(candidate => candidate.id);
    const rank = candidateIds.indexOf(row.expectedId) + 1;
    total += weight;
    if (rank > 0) {
      recalled += weight;
      reciprocalRank += weight / rank;
      if (rank === 1) top1 += weight;
      if (rank <= 5) top5 += weight;
    }
    return { id: row.id, expectedId: row.expectedId, weight, rank, candidateIds, stats: result.stats };
  });
  return { cases: cases.length, total, recalled, top1, top5, meanReciprocalRank: total ? reciprocalRank / total : 0, rows };
}
