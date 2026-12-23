import type { CareTask } from '@prisma/client';

/** The completion score of a set of tasks (D8). Shared by the score service and care history (WP4.3). */
export interface DayScore {
  scheduled: number;
  closed: number;
  done_with_proof: number;
  missed: number;
  skipped: number;
  excepted: number;
  flagged: number;
  pending: number;
  score: number | null;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
const flagsOf = (t: Pick<CareTask, 'flags'>) => (Array.isArray(t.flags) ? (t.flags as string[]) : []);

export function scoreOf(tasks: Pick<CareTask, 'status' | 'flags' | 'reviewStatus'>[]): DayScore {
  const closed = tasks.filter((t) => t.status !== 'PENDING');
  const excepted = closed.filter((t) => t.reviewStatus === 'EXCEPTION');
  const counted = closed.filter((t) => t.reviewStatus !== 'EXCEPTION');
  // Proof the RM rejected counts as missed (WP2.3).
  const rejected = (t: Pick<CareTask, 'reviewStatus'>) => t.reviewStatus === 'REJECTED';
  const proven = counted.filter(
    (t) => t.status === 'DONE' && !rejected(t) && (!flagsOf(t).includes('PARTIAL_PROOF') || ['APPROVED', 'NONE'].includes(t.reviewStatus)),
  );
  return {
    scheduled: tasks.length,
    closed: closed.length,
    done_with_proof: proven.length,
    missed: counted.filter((t) => t.status === 'MISSED' || rejected(t)).length,
    skipped: counted.filter((t) => t.status === 'SKIPPED').length,
    excepted: excepted.length,
    flagged: closed.filter((t) => flagsOf(t).some((f) => f !== 'MISSED')).length,
    pending: tasks.length - closed.length,
    score: counted.length ? round2((proven.length / counted.length) * 100) : null,
  };
}

