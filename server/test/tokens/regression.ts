export const absoluteTolerance = 20;

export function compareTokens(previous: number | undefined, current: number, budget?: number) {
  const delta = previous === undefined ? undefined : current - previous;
  const percent = previous && delta !== undefined ? (delta * 100) / previous : undefined;
  let verdict: 'pass' | 'warning' | 'review' = 'pass';
  if (
    (budget !== undefined && current > budget) ||
    (delta !== undefined && delta > absoluteTolerance && (percent === undefined || percent > 25))
  ) {
    verdict = 'review';
  } else if (
    delta !== undefined &&
    delta > absoluteTolerance &&
    percent !== undefined &&
    percent > 10
  ) {
    verdict = 'warning';
  }
  return { previous, current, delta, percent, budget, verdict };
}

export type Blocker =
  | 'full-board-read'
  | 'duplicate-data'
  | 'unrelated-metadata'
  | 'unbounded-page'
  | 'denial-leak'
  | 'incorrect-result';

export function blocksRelease(
  checks: readonly { verdict: ReturnType<typeof compareTokens>['verdict'] }[],
  failures: readonly Blocker[],
) {
  return failures.length > 0 || checks.some(({ verdict }) => verdict === 'review');
}
