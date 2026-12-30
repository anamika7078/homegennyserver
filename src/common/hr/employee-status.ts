/**
 * HRMS P1 status lifecycle (BRD §3.1 B, §14.4). One place that says which
 * statuses count as "working here", so payroll, crons and lists never drop a
 * person whose status moved from Active to Probation or Confirmed.
 *
 * Legacy values stay valid: Active (before P1 everybody was Active),
 * Inactive and Resigned (read as not working; new exits are Exited).
 */
export const EMPLOYEE_STATUSES = [
  'Active', 'Probation', 'Confirmed', 'Notice Period', 'On Leave', 'Suspended', 'On Hold', 'Exited',
] as const;
export type EmployeeStatus = (typeof EMPLOYEE_STATUSES)[number];

/** Paid, on the active headcount, can sign in. */
export const ACTIVE_EMPLOYEE_STATUSES: string[] = ['Active', 'Probation', 'Confirmed', 'Notice Period', 'On Leave'];
/** Statuses HR can set by hand (Exited only through the exit flow). */
export const SETTABLE_EMPLOYEE_STATUSES: string[] = ['Active', 'Probation', 'Confirmed', 'Notice Period', 'On Leave', 'Suspended', 'On Hold'];
/** Gone: legacy Resigned / Inactive and the new Exited. */
export const LEFT_EMPLOYEE_STATUSES: string[] = ['Exited', 'Resigned', 'Inactive'];

export const isActiveEmployeeStatus = (s: string | null | undefined) =>
  ACTIVE_EMPLOYEE_STATUSES.some((a) => a.toLowerCase() === String(s ?? '').trim().toLowerCase());

/** SQL list for `status IN (…)` / Prisma `in`, matching any letter case. */
export const ACTIVE_STATUS_SQL = `(${ACTIVE_EMPLOYEE_STATUSES.map((s) => `'${s.toLowerCase()}'`).join(', ')})`;
