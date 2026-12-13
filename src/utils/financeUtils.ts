const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Converts a dollar amount to integer cents using half-up rounding to avoid
 * IEEE-754 floating-point drift.
 */
export function toCents(amount: number): number {
  const numeric = Number(amount);
  if (!Number.isFinite(numeric)) return 0;
  return Math.round((numeric + Math.sign(numeric) * Number.EPSILON) * 100);
}

/**
 * Converts integer cents back to a 2-decimal dollar number.
 */
export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

/**
 * Rounds a dollar value precisely to 2 decimal places.
 */
export function roundCurrency(amount: number): number {
  return fromCents(toCents(amount));
}

/**
 * Precisely sums an array of dollar amounts in integer cents.
 */
export function sumCurrency(amounts: readonly number[]): number {
  const totalCents = amounts.reduce((sum, value) => sum + toCents(value), 0);
  return fromCents(totalCents);
}

/**
 * Precisely subtracts `b` from `a` in integer cents.
 */
export function subtractCurrency(a: number, b: number): number {
  return fromCents(toCents(a) - toCents(b));
}

/**
 * Calculates a 0-100 percentage rounded to 2 decimal places using integer-cent ratios.
 */
export function calculatePercentage(part: number, total: number): number {
  const totalCents = toCents(total);
  if (totalCents <= 0) return 0;
  const partCents = Math.max(0, toCents(part));
  const rawPercent = (partCents / totalCents) * 100;
  return Math.min(100, Math.round((rawPercent + Number.EPSILON) * 100) / 100);
}

/**
 * Returns the number of days in a given UTC year and 0-indexed month.
 */
export function getDaysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * Clamps a day-of-month (1-31) to the last valid day of the specified UTC month.
 */
export function clampDayToMonth(day: number, year: number, month: number): number {
  const maxDay = getDaysInUtcMonth(year, month);
  return Math.min(Math.max(1, Math.trunc(day)), maxDay);
}

/**
 * Builds a UTC midnight Date/epoch ms for (year, month, day), falling back to the
 * last valid day of that month if `day` exceeds the month's length (e.g. 31st in Feb/Apr).
 */
export function buildClampedUtcDateMs(year: number, month: number, day: number): number {
  return Date.UTC(year, month, clampDayToMonth(day, year, month));
}

export function buildClampedUtcDate(year: number, month: number, day: number): Date {
  return new Date(buildClampedUtcDateMs(year, month, day));
}

/**
 * Parses a date input (`YYYY-MM-DD`, ISO string, or Date) into a UTC midnight Date,
 * clamping month-end days like `2026-02-31` to `2026-02-28` instead of overflowing.
 */
export function parseAndClampUtcDate(value: unknown): Date | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(
      Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
    );
  }

  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const ymdMatch = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(trimmed);
  if (ymdMatch) {
    const year = Number(ymdMatch[1]);
    const monthIndex = Number(ymdMatch[2]) - 1;
    const day = Number(ymdMatch[3]);
    if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return null;
    return buildClampedUtcDate(year, monthIndex, day);
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Date(
    Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()),
  );
}

/**
 * Resolves the effective UTC date in a given month for a monthly day-of-month (1-31).
 */
export function resolveEffectiveDateForMonth(
  dayOfMonth: number,
  year: number,
  month: number,
): Date {
  return buildClampedUtcDate(year, month, dayOfMonth);
}

/**
 * Returns the UTC Sunday-Saturday week boundaries containing the given UTC date.
 */
export function getUtcWeekBounds(referenceDate: Date): {
  weekStartMs: number;
  weekEndMs: number;
  todayStartMs: number;
  todayEndMs: number;
} {
  const year = referenceDate.getUTCFullYear();
  const month = referenceDate.getUTCMonth();
  const date = referenceDate.getUTCDate();
  const dayOfWeek = referenceDate.getUTCDay();

  const todayStartMs = Date.UTC(year, month, date);
  const todayEndMs = todayStartMs + MS_PER_DAY - 1;
  const weekStartMs = todayStartMs - dayOfWeek * MS_PER_DAY;
  const weekEndMs = weekStartMs + 7 * MS_PER_DAY - 1;

  return { weekStartMs, weekEndMs, todayStartMs, todayEndMs };
}

export type BillScheduleFrequency = 'one-time' | 'weekly' | 'biweekly' | 'monthly' | 'yearly';

export interface BillScheduleLike {
  dueDate: number;
  frequency: BillScheduleFrequency;
  isPaid: boolean;
  nextDueDate?: Date | string | null;
  lastPaidDate?: Date | string | null;
}

/**
 * Advances a bill's due date by one billing cycle from `currentDueDate`,
 * anchoring monthly/yearly clamping on the original `anchorDueDay` (1-31)
 * so month-end dates (e.g., 31st -> Feb 28 -> Mar 31) never drift permanently.
 */
export function advanceBillDueDate(
  currentDueDate: Date,
  anchorDueDay: number,
  frequency: BillScheduleFrequency,
  now: Date = new Date(),
): Date {
  const baseYear = currentDueDate.getUTCFullYear();
  const baseMonth = currentDueDate.getUTCMonth();
  const baseDay = currentDueDate.getUTCDate();
  const baseStartMs = Date.UTC(baseYear, baseMonth, baseDay);
  const todayStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  if (frequency === 'monthly') {
    return buildClampedUtcDate(baseYear, baseMonth + 1, anchorDueDay);
  }

  if (frequency === 'yearly') {
    return buildClampedUtcDate(baseYear + 1, baseMonth, anchorDueDay);
  }

  if (frequency === 'weekly' || frequency === 'biweekly') {
    const stepMs = (frequency === 'weekly' ? 7 : 14) * MS_PER_DAY;
    let nextMs = baseStartMs + stepMs;
    while (nextMs <= todayStartMs) {
      nextMs += stepMs;
    }
    return new Date(nextMs);
  }

  return new Date(baseStartMs);
}

/**
 * Resolves the effective UTC-midnight next due date for a bill.
 * - Uses persisted `bill.nextDueDate` when present.
 * - Legacy fallback: if `bill.nextDueDate` is missing on an existing recurring bill,
 *   checks whether `bill.lastPaidDate` already covers the current billing cycle and,
 *   if so, returns the rolled-forward next cycle date instead of rebuilding the current month.
 */
export function resolveEffectiveNextDueDate(
  bill: BillScheduleLike,
  now: Date = new Date(),
): Date {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const todayStartMs = Date.UTC(year, month, now.getUTCDate());

  if (bill.nextDueDate) {
    const parsed = parseAndClampUtcDate(bill.nextDueDate);
    if (parsed) {
      return parsed;
    }
  }

  const currentMonthDue = buildClampedUtcDate(year, month, bill.dueDate);

  if (bill.frequency !== 'one-time' && bill.lastPaidDate) {
    const lastPaid = new Date(bill.lastPaidDate);
    if (!Number.isNaN(lastPaid.getTime())) {
      const lastPaidYear = lastPaid.getUTCFullYear();
      const lastPaidMonth = lastPaid.getUTCMonth();
      const lastPaidStartMs = Date.UTC(lastPaidYear, lastPaidMonth, lastPaid.getUTCDate());

      if (bill.frequency === 'monthly') {
        const lastPaidMonthIdx = lastPaidYear * 12 + lastPaidMonth;
        const currentMonthIdx = year * 12 + month;
        if (lastPaidMonthIdx >= currentMonthIdx) {
          return buildClampedUtcDate(year, month + 1, bill.dueDate);
        }
      } else if (bill.frequency === 'yearly') {
        if (lastPaidYear >= year) {
          return buildClampedUtcDate(year + 1, month, bill.dueDate);
        }
      } else if (bill.frequency === 'weekly' || bill.frequency === 'biweekly') {
        const stepMs = (bill.frequency === 'weekly' ? 7 : 14) * MS_PER_DAY;
        if (
          lastPaidStartMs >= currentMonthDue.getTime() - stepMs &&
          lastPaidStartMs <= todayStartMs
        ) {
          return advanceBillDueDate(currentMonthDue, bill.dueDate, bill.frequency, now);
        }
      }
    }
  }

  return currentMonthDue;
}

/**
 * Determines whether a recurring bill has already been paid for the current calendar month/cycle.
 * Strictly requires `bill.lastPaidDate` AND `effectiveNextDueDate` in a later calendar month than `now`,
 * preventing newly-created unpaid bills from falsely showing as paid while keeping upcoming
 * same-month weekly/biweekly obligations in the current-month unpaid total.
 */
export function isBillPaidForCurrentCycle(
  bill: BillScheduleLike,
  effectiveNextDueDate: Date,
  now: Date = new Date(),
): boolean {
  if (bill.frequency === 'one-time') {
    return Boolean(bill.isPaid);
  }
  if (!bill.lastPaidDate) {
    return false;
  }

  const nowMonthIdx = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const dueMonthIdx =
    effectiveNextDueDate.getUTCFullYear() * 12 + effectiveNextDueDate.getUTCMonth();

  return dueMonthIdx > nowMonthIdx;
}

export type IncomeScheduleFrequency =
  | 'weekly'
  | 'biweekly'
  | 'twice-monthly'
  | 'monthly'
  | 'irregular';

export interface IncomeScheduleLike {
  paySchedule: IncomeScheduleFrequency;
  nextPayDate: Date;
  firstPayDay?: number;
  secondPayDay?: number;
}

/**
 * Resolves the next upcoming paycheck UTC date (>= todayStartMs) for an income source.
 * Used consistently by Dashboard, Weekly Check-In, and Paycheck Planner.
 */
export function resolveNextPayDateMs(
  income: IncomeScheduleLike,
  todayStartMs: number,
): number {
  const anchor = income.nextPayDate;
  const anchorMs = Date.UTC(
    anchor.getUTCFullYear(),
    anchor.getUTCMonth(),
    anchor.getUTCDate(),
  );

  if (anchorMs >= todayStartMs) {
    return anchorMs;
  }

  if (income.paySchedule === 'irregular') {
    return anchorMs;
  }

  if (income.paySchedule === 'weekly' || income.paySchedule === 'biweekly') {
    const stepMs = (income.paySchedule === 'weekly' ? 7 : 14) * MS_PER_DAY;
    const stepsForward = Math.ceil((todayStartMs - anchorMs) / stepMs);
    return anchorMs + stepsForward * stepMs;
  }

  const today = new Date(todayStartMs);
  const y = today.getUTCFullYear();
  let m = today.getUTCMonth();
  const anchorDay = anchor.getUTCDate();

  if (income.paySchedule === 'twice-monthly') {
    const d1 =
      typeof income.firstPayDay === 'number'
        ? income.firstPayDay
        : anchorDay <= 15
          ? anchorDay
          : anchorDay - 15;
    const d2 =
      typeof income.secondPayDay === 'number'
        ? income.secondPayDay
        : d1 + 15 <= 31
          ? d1 + 15
          : d1;
    const firstDay = Math.min(d1, d2);
    const secondDay = Math.max(d1, d2);

    for (let offset = 0; offset < 3; offset += 1) {
      const firstCandidate = buildClampedUtcDateMs(y, m + offset, firstDay);
      if (firstCandidate >= todayStartMs) return firstCandidate;

      const secondCandidate = buildClampedUtcDateMs(y, m + offset, secondDay);
      if (secondCandidate >= todayStartMs) return secondCandidate;
    }
  }

  while (true) {
    const candidate = buildClampedUtcDateMs(y, m, anchorDay);
    if (candidate >= todayStartMs) return candidate;
    m += 1;
  }
}

/**
 * Resolves the *following* paycheck UTC date strictly after `payDateMs`
 * based on the user's income pay schedule. Used to define a paycheck's
 * bill coverage window (`payDateMs` through `followingPayDateMs - 1 day`).
 */
export function resolveFollowingPayDateMs(
  income: IncomeScheduleLike | null | undefined,
  payDateMs: number,
): number {
  const paySchedule: IncomeScheduleFrequency = income?.paySchedule ?? 'biweekly';

  if (paySchedule === 'weekly') {
    return payDateMs + 7 * MS_PER_DAY;
  }

  if (paySchedule === 'biweekly' || paySchedule === 'irregular') {
    return payDateMs + 14 * MS_PER_DAY;
  }

  const payDate = new Date(payDateMs);
  const y = payDate.getUTCFullYear();
  const m = payDate.getUTCMonth();
  const anchorDay = income?.nextPayDate
    ? income.nextPayDate.getUTCDate()
    : payDate.getUTCDate();

  if (paySchedule === 'twice-monthly') {
    const d1 =
      typeof income?.firstPayDay === 'number'
        ? income.firstPayDay
        : anchorDay <= 15
          ? anchorDay
          : anchorDay - 15;
    const d2 =
      typeof income?.secondPayDay === 'number'
        ? income.secondPayDay
        : d1 + 15 <= 31
          ? d1 + 15
          : d1;
    const firstDay = Math.min(d1, d2);
    const secondDay = Math.max(d1, d2);

    for (let offset = 0; offset < 3; offset += 1) {
      const firstCandidate = buildClampedUtcDateMs(y, m + offset, firstDay);
      if (firstCandidate > payDateMs) return firstCandidate;

      const secondCandidate = buildClampedUtcDateMs(y, m + offset, secondDay);
      if (secondCandidate > payDateMs) return secondCandidate;
    }
  }

  // Monthly: advance one calendar month anchored on anchorDay
  return buildClampedUtcDateMs(y, m + 1, anchorDay);
}

/**
 * Resolves the strictly upcoming paycheck UTC date (> todayStartMs) for Dashboard
 * cash-flow lookahead.
 * - Ignores past or same-day `irregular` incomes (returns null) so historical
 *   entries never drag "Next paycheck" into the past.
 * - For recurring schedules, if today IS payday (already counted in
 *   `incomeReceivedThisMonth`), advances to the strictly following payday so bills
 *   due during the new pay period remain reserved.
 */
export function resolveNextUpcomingPayDateMs(
  income: IncomeScheduleLike,
  todayStartMs: number,
): number | null {
  const anchor = income.nextPayDate;
  const anchorMs = Date.UTC(
    anchor.getUTCFullYear(),
    anchor.getUTCMonth(),
    anchor.getUTCDate(),
  );

  if (income.paySchedule === 'irregular') {
    return anchorMs > todayStartMs ? anchorMs : null;
  }

  const nextMs = resolveNextPayDateMs(income, todayStartMs);
  if (nextMs <= todayStartMs) {
    return resolveFollowingPayDateMs(income, nextMs);
  }

  return nextMs;
}

