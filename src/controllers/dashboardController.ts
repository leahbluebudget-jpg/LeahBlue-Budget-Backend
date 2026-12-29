import { NextFunction, Request, Response } from 'express';
import { Bill, IBill } from '../models/Bill';
import { Expense } from '../models/Expense';
import { Goal, IGoal, IGoalContribution } from '../models/Goal';
import { IIncome, Income, PaySchedule } from '../models/Income';
import { requireUserId } from '../utils/controllerHelpers';
import {
  buildClampedUtcDateMs,
  calculatePercentage,
  fromCents,
  getUtcWeekBounds,
  resolveEffectiveNextDueDate,
  resolveNextUpcomingPayDateMs,
  roundCurrency,
  sumCurrency,
  toCents,
} from '../utils/financeUtils';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const MONTHLY_INCOME_MULTIPLIERS: Record<PaySchedule, number> = {
  weekly: 52 / 12,
  biweekly: 26 / 12,
  'twice-monthly': 2,
  monthly: 1,
  irregular: 1,
};

/**
 * Counts how many paychecks from an income source occur within `[rangeStartMs, rangeEndMs]` (inclusive).
 */
function countPaychecksInRange(
  income: IIncome,
  rangeStartMs: number,
  rangeEndMs: number,
): number {
  const anchor = income.nextPayDate;
  const anchorDay = anchor.getUTCDate();
  const anchorMs = Date.UTC(
    anchor.getUTCFullYear(),
    anchor.getUTCMonth(),
    anchor.getUTCDate(),
  );

  // Clamp lower bound so newly created incomes never back-project paydays before creation/anchor
  let effectiveRangeStartMs = rangeStartMs;
  if (income.createdAt) {
    const createdDate = new Date(income.createdAt);
    if (!Number.isNaN(createdDate.getTime())) {
      const createdStartMs = Date.UTC(
        createdDate.getUTCFullYear(),
        createdDate.getUTCMonth(),
        createdDate.getUTCDate(),
      );
      const incomeLowerBoundMs = Math.min(createdStartMs, anchorMs);
      effectiveRangeStartMs = Math.max(rangeStartMs, incomeLowerBoundMs);
    }
  }

  if (effectiveRangeStartMs > rangeEndMs) {
    return 0;
  }

  if (income.paySchedule === 'irregular') {
    return anchorMs >= effectiveRangeStartMs && anchorMs <= rangeEndMs ? 1 : 0;
  }

  if (income.paySchedule === 'weekly' || income.paySchedule === 'biweekly') {
    const stepMs = (income.paySchedule === 'weekly' ? 7 : 14) * MS_PER_DAY;
    let cursorMs = anchorMs;

    if (cursorMs < effectiveRangeStartMs) {
      cursorMs += Math.ceil((effectiveRangeStartMs - cursorMs) / stepMs) * stepMs;
    } else if (cursorMs > effectiveRangeStartMs) {
      cursorMs -= Math.floor((cursorMs - effectiveRangeStartMs) / stepMs) * stepMs;
    }

    let count = 0;
    while (cursorMs <= rangeEndMs) {
      if (cursorMs >= effectiveRangeStartMs) count += 1;
      cursorMs += stepMs;
    }
    return count;
  }

  const startDate = new Date(effectiveRangeStartMs);
  const endDate = new Date(rangeEndMs);
  const startMonthIndex = startDate.getUTCFullYear() * 12 + startDate.getUTCMonth();
  const endMonthIndex = endDate.getUTCFullYear() * 12 + endDate.getUTCMonth();

  let count = 0;
  for (let mIdx = startMonthIndex; mIdx <= endMonthIndex; mIdx += 1) {
    const y = Math.floor(mIdx / 12);
    const m = mIdx % 12;

    if (income.paySchedule === 'monthly') {
      const payMs = buildClampedUtcDateMs(y, m, anchorDay);
      if (payMs >= effectiveRangeStartMs && payMs <= rangeEndMs) count += 1;
    } else {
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
      const firstMs = buildClampedUtcDateMs(y, m, firstDay);
      const secondMs = buildClampedUtcDateMs(y, m, secondDay);
      if (firstMs >= effectiveRangeStartMs && firstMs <= rangeEndMs) count += 1;
      if (
        secondDay !== firstDay &&
        secondMs >= effectiveRangeStartMs &&
        secondMs <= rangeEndMs
      ) {
        count += 1;
      }
    }
  }

  return count;
}

/**
 * Resolves the effective due date for a bill using its persisted `nextDueDate`
 * (or legacy `lastPaidDate` fallback) via `resolveEffectiveNextDueDate`.
 * If an unpaid bill's effective due date has already passed, flags it as overdue.
 */
function resolveNextBillDueDateMs(
  bill: IBill,
  now: Date,
  todayStartMs: number,
): { dueMs: number; isOverdue: boolean } {
  const effectiveDueDate = resolveEffectiveNextDueDate(bill, now);
  const dueMs = effectiveDueDate.getTime();
  const isOverdue = !bill.isPaid && dueMs < todayStartMs;
  return { dueMs, isOverdue };
}

function serializeUpcomingBill(bill: IBill, dueMs: number, isOverdue: boolean) {
  return {
    _id: bill._id,
    name: bill.name,
    amount: roundCurrency(bill.amount),
    dueDate: bill.dueDate,
    frequency: bill.frequency,
    category: bill.category,
    isPaid: bill.isPaid,
    isOverdue,
    nextDueDate: new Date(dueMs).toISOString(),
  };
}

/**
 * Estimates monthly income using the same cadence multipliers as the Budget Planner:
 * weekly * 52/12, biweekly * 26/12, twice-monthly * 2, monthly * 1.
 * Irregular/one-off incomes are only included when their `nextPayDate` falls inside
 * the current UTC month (`[monthStartMs, monthEndMs]`) so prior-month bonuses do not
 * inflate future monthly projections.
 */
function calculateEstimatedMonthlyIncome(
  incomes: IIncome[],
  monthStartMs: number,
  monthEndMs: number,
): number {
  const totalCents = incomes.reduce((sumCents, income) => {
    if (income.paySchedule === 'irregular') {
      const anchor = income.nextPayDate;
      const anchorMs = Date.UTC(
        anchor.getUTCFullYear(),
        anchor.getUTCMonth(),
        anchor.getUTCDate(),
      );
      if (anchorMs < monthStartMs || anchorMs > monthEndMs) {
        return sumCents;
      }
      return sumCents + toCents(income.amount);
    }

    const multiplier = MONTHLY_INCOME_MULTIPLIERS[income.paySchedule] ?? 1;
    return sumCents + Math.round(toCents(income.amount) * multiplier);
  }, 0);

  return fromCents(totalCents);
}

/**
 * Calculates income actually received so far this month (cash-in-hand up to today).
 */
function calculateReceivedMonthlyIncome(
  incomes: IIncome[],
  monthStartMs: number,
  todayEndMs: number,
): number {
  const receivedCents = incomes.reduce((sumCents, income) => {
    const count = countPaychecksInRange(income, monthStartMs, todayEndMs);
    return sumCents + toCents(income.amount) * count;
  }, 0);

  return fromCents(receivedCents);
}

/**
 * Filters unpaid bills due before the user's earliest next pay date or overdue.
 */
function computeUpcomingBills(
  incomes: IIncome[],
  unpaidBills: IBill[],
  now: Date,
  todayStartMs: number,
) {
  const upcomingPayDates = incomes
    .map((inc) => resolveNextUpcomingPayDateMs(inc, todayStartMs))
    .filter((ms): ms is number => ms !== null);

  const earliestNextPayDateMs =
    upcomingPayDates.length > 0 ? Math.min(...upcomingPayDates) : null;

  const resolvedUnpaid = unpaidBills.map((bill) => {
    const { dueMs, isOverdue } = resolveNextBillDueDateMs(bill, now, todayStartMs);
    return { bill, dueMs, isOverdue };
  });

  const upcomingBills =
    earliestNextPayDateMs === null
      ? resolvedUnpaid
          .sort((a, b) => a.dueMs - b.dueMs)
          .map(({ bill, dueMs, isOverdue }) => serializeUpcomingBill(bill, dueMs, isOverdue))
      : resolvedUnpaid
          .filter(({ dueMs, isOverdue }) => isOverdue || dueMs <= earliestNextPayDateMs)
          .sort((a, b) => a.dueMs - b.dueMs)
          .map(({ bill, dueMs, isOverdue }) => serializeUpcomingBill(bill, dueMs, isOverdue));

  const upcomingBillsTotal = sumCurrency(upcomingBills.map((bill) => bill.amount));

  return { earliestNextPayDateMs, upcomingBills, upcomingBillsTotal };
}

function sumPaidBillsForMonth(
  bills: readonly IBill[],
  monthStartMs: number,
  monthEndMs: number,
  excludeBillIds?: ReadonlySet<string>,
): number {
  const paidCents = bills.reduce((sumCents, bill) => {
    if (!bill.isPaid) return sumCents;
    if (excludeBillIds && excludeBillIds.has(bill._id.toString())) {
      return sumCents;
    }
    if (
      Array.isArray(bill.paymentHistory) &&
      bill.paymentHistory.some((entry) => Boolean(entry.expenseId))
    ) {
      return sumCents;
    }
    if (!bill.lastPaidDate) return sumCents;
    const paidMs = new Date(bill.lastPaidDate).getTime();
    if (Number.isNaN(paidMs)) return sumCents;
    return paidMs >= monthStartMs && paidMs <= monthEndMs
      ? sumCents + toCents(bill.amount)
      : sumCents;
  }, 0);

  return fromCents(paidCents);
}

/**
 * Calculates savings contributions/allocations for the current month.
 * - Clamps net monthly contributions at >= 0 so prior-month withdrawals never
 *   produce negative "Savings this month" or inflate Safe-to-Spend.
 * - Stops reserving `monthlyContribution` for goals already >= 100% funded.
 * - Uses `Math.max(plannedMonthly, actualMonthContributions)` when both exist.
 * - Never subtracts cumulative all-time saved balances from a single month's budget.
 */
function calculateCurrentMonthSavings(
  goals: readonly IGoal[],
  monthStartMs: number,
  monthEndMs: number,
): number {
  const savingsCents = goals.reduce((sumCents, goal) => {
    const rawMonthContributionsCents =
      Array.isArray(goal.contributions) && goal.contributions.length > 0
        ? goal.contributions.reduce((cSum: number, c: IGoalContribution) => {
            const cTime = new Date(c.date).getTime();
            return cTime >= monthStartMs && cTime <= monthEndMs ? cSum + toCents(c.amount) : cSum;
          }, 0)
        : 0;
    const monthContributionsCents = Math.max(0, rawMonthContributionsCents);

    const isGoalComplete =
      toCents(goal.targetAmount) > 0 && toCents(goal.savedAmount) >= toCents(goal.targetAmount);

    const plannedMonthlyCents =
      !isGoalComplete &&
      typeof goal.monthlyContribution === 'number' &&
      goal.monthlyContribution > 0
        ? toCents(goal.monthlyContribution)
        : 0;

    return sumCents + Math.max(plannedMonthlyCents, monthContributionsCents);
  }, 0);

  return fromCents(savingsCents);
}

function calculateRemainingBudget(
  currentMonthIncome: number,
  currentMonthExpenses: number,
  currentMonthPaidBills: number,
  upcomingUnpaidBillsTotal: number,
  totalSavingsContributions: number,
): number {
  return fromCents(
    toCents(currentMonthIncome) -
      toCents(currentMonthExpenses) -
      toCents(currentMonthPaidBills) -
      toCents(upcomingUnpaidBillsTotal) -
      toCents(totalSavingsContributions),
  );
}

/**
 * Computes current-month income, expenses, upcoming bills, savings contributions,
 * remaining budget, and category breakdown for the authenticated user.
 */
export async function getDashboardSummary(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const todayStartMs = Date.UTC(year, month, now.getUTCDate());
    const monthStart = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
    const monthEnd = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));

    const [incomes, expenses, allBills, goals, linkedExpenseBillIds] = await Promise.all([
      Income.find({ userId }),
      Expense.find({
        userId,
        date: { $gte: monthStart, $lte: monthEnd },
      }),
      Bill.find({ userId }).sort({ dueDate: 1, name: 1 }),
      Goal.find({ userId }),
      Expense.distinct('billId', { userId, billId: { $ne: null } }),
    ]);

    const unpaidBills = allBills.filter((bill) => !bill.isPaid);

    // Track bills that already have a linked Expense in ANY month to prevent cross-month double-counting
    const allLinkedBillIds = new Set(
      linkedExpenseBillIds.filter(Boolean).map((id: unknown) => String(id)),
    );

    // Unlinked paid bills (e.g. legacy records without a linked Expense)
    const unlinkedPaidBillsThisMonth = sumPaidBillsForMonth(
      allBills,
      monthStart.getTime(),
      monthEnd.getTime(),
      allLinkedBillIds,
    );

    // Total paid bills for reporting (linked bill expenses + unlinked paid bills)
    const linkedBillExpensesCents = expenses.reduce((sumCents, expense) => {
      return expense.billId ? sumCents + toCents(expense.amount) : sumCents;
    }, 0);
    const currentMonthPaidBills = fromCents(
      linkedBillExpensesCents + toCents(unlinkedPaidBillsThisMonth),
    );

    const todayEndMs = Date.UTC(year, month, now.getUTCDate(), 23, 59, 59, 999);
    const projectedMonthlyIncome = calculateEstimatedMonthlyIncome(
      incomes,
      monthStart.getTime(),
      monthEnd.getTime(),
    );
    const incomeReceivedThisMonth = calculateReceivedMonthlyIncome(
      incomes,
      monthStart.getTime(),
      todayEndMs,
    );
    const currentMonthIncome = projectedMonthlyIncome;

    const categoryMap = new Map<string, { totalCents: number; count: number }>();
    let totalExpensesCents = 0;

    for (const expense of expenses) {
      const expenseCents = toCents(expense.amount);
      totalExpensesCents += expenseCents;
      const categoryName = expense.category.trim() || 'Uncategorized';
      const existing = categoryMap.get(categoryName);
      if (existing) {
        existing.totalCents += expenseCents;
        existing.count += 1;
      } else {
        categoryMap.set(categoryName, { totalCents: expenseCents, count: 1 });
      }
    }

    const currentMonthExpenses = fromCents(totalExpensesCents);

    const expensesByCategory = Array.from(categoryMap.entries())
      .map(([category, stats]) => ({
        category,
        total: fromCents(stats.totalCents),
        count: stats.count,
      }))
      .sort((a, b) => b.total - a.total);

    const { earliestNextPayDateMs, upcomingBills, upcomingBillsTotal } =
      computeUpcomingBills(incomes, unpaidBills, now, todayStartMs);

    const totalSavingsContributions = calculateCurrentMonthSavings(
      goals,
      monthStart.getTime(),
      monthEnd.getTime(),
    );
    // Safe-to-Spend formula reflects cash-in-hand actually received so far,
    // deducting current expenses, unlinked paid bills, upcoming bills before next payday, and current month savings.
    const availableUntilPayday = calculateRemainingBudget(
      incomeReceivedThisMonth,
      currentMonthExpenses,
      unlinkedPaidBillsThisMonth,
      upcomingBillsTotal,
      totalSavingsContributions,
    );
    const remainingBudget = availableUntilPayday;

    const monthLabel = `${year}-${String(month + 1).padStart(2, '0')}`;

    res.status(200).json({
      month: monthLabel,
      incomeReceivedThisMonth,
      projectedMonthlyIncome,
      currentMonthIncome,
      currentMonthExpenses,
      currentMonthPaidBills,
      upcomingBillsTotal,
      billsToPrepareFor: upcomingBillsTotal,
      totalSavingsContributions,
      savingsThisMonth: totalSavingsContributions,
      availableUntilPayday,
      remainingBudget,
      expensesByCategory,
      nextPayDate:
        earliestNextPayDateMs !== null
          ? new Date(earliestNextPayDateMs).toISOString()
          : null,
      upcomingBills,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Computes the Weekly Check-in snapshot: income received this week, bills due in the
 * next 7 days, spending this week, monthly remaining budget, and overall goals progress.
 */
export async function getWeeklyCheckIn(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const { weekStartMs, weekEndMs, todayStartMs, todayEndMs } = getUtcWeekBounds(now);
    const next7DaysEndMs = todayStartMs + 7 * MS_PER_DAY - 1;

    const monthStart = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
    const monthEnd = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));

    const queryStart = new Date(Math.min(monthStart.getTime(), weekStartMs));
    const queryEnd = new Date(Math.max(monthEnd.getTime(), weekEndMs));

    const [incomes, expenses, allBills, goals, linkedExpenseBillIds] = await Promise.all([
      Income.find({ userId }),
      Expense.find({
        userId,
        date: { $gte: queryStart, $lte: queryEnd },
      }),
      Bill.find({ userId }).sort({ dueDate: 1, name: 1 }),
      Goal.find({ userId }),
      Expense.distinct('billId', { userId, billId: { $ne: null } }),
    ]);

    const unpaidBills = allBills.filter((bill) => !bill.isPaid);

    const incomeReceivedCents = incomes.reduce((sumCents, income) => {
      const count = countPaychecksInRange(income, weekStartMs, todayEndMs);
      return sumCents + toCents(income.amount) * count;
    }, 0);
    const incomeReceivedThisWeek = fromCents(incomeReceivedCents);

    const billsDueNext7Days = unpaidBills
      .map((bill) => {
        const { dueMs, isOverdue } = resolveNextBillDueDateMs(bill, now, todayStartMs);
        return { bill, dueMs, isOverdue };
      })
      .filter(({ dueMs, isOverdue }) => isOverdue || (dueMs >= todayStartMs && dueMs <= next7DaysEndMs))
      .sort((a, b) => a.dueMs - b.dueMs)
      .map(({ bill, dueMs, isOverdue }) => serializeUpcomingBill(bill, dueMs, isOverdue));

    const spendingThisWeekCents = expenses.reduce((sumCents, expense) => {
      const ts = expense.date.getTime();
      return ts >= weekStartMs && ts <= weekEndMs ? sumCents + toCents(expense.amount) : sumCents;
    }, 0);
    const spendingThisWeek = fromCents(spendingThisWeekCents);

    const incomeReceivedThisMonth = calculateReceivedMonthlyIncome(
      incomes,
      monthStart.getTime(),
      todayEndMs,
    );
    const monthStartMs = monthStart.getTime();
    const monthEndMs = monthEnd.getTime();
    const currentMonthExpensesCents = expenses.reduce((sumCents, expense) => {
      const ts = expense.date.getTime();
      return ts >= monthStartMs && ts <= monthEndMs
        ? sumCents + toCents(expense.amount)
        : sumCents;
    }, 0);

    const { upcomingBillsTotal } = computeUpcomingBills(
      incomes,
      unpaidBills,
      now,
      todayStartMs,
    );

    const allLinkedBillIds = new Set(
      linkedExpenseBillIds.filter(Boolean).map((id: unknown) => String(id)),
    );
    const unlinkedPaidBillsThisMonth = sumPaidBillsForMonth(
      allBills,
      monthStartMs,
      monthEndMs,
      allLinkedBillIds,
    );
    const linkedBillExpensesCents = expenses.reduce((sumCents, expense) => {
      const ts = expense.date.getTime();
      return expense.billId && ts >= monthStartMs && ts <= monthEndMs
        ? sumCents + toCents(expense.amount)
        : sumCents;
    }, 0);
    const currentMonthPaidBills = fromCents(
      linkedBillExpensesCents + toCents(unlinkedPaidBillsThisMonth),
    );

    const totalSaved = sumCurrency(goals.map((g) => g.savedAmount));
    const totalTarget = sumCurrency(goals.map((g) => g.targetAmount));
    const completedGoalsCount = goals.filter(
      (g) => toCents(g.targetAmount) > 0 && toCents(g.savedAmount) >= toCents(g.targetAmount),
    ).length;

    const currentMonthSavings = calculateCurrentMonthSavings(goals, monthStartMs, monthEndMs);
    const remainingBudget = calculateRemainingBudget(
      incomeReceivedThisMonth,
      fromCents(currentMonthExpensesCents),
      unlinkedPaidBillsThisMonth,
      upcomingBillsTotal,
      currentMonthSavings,
    );

    res.status(200).json({
      weekStart: new Date(weekStartMs).toISOString(),
      weekEnd: new Date(weekEndMs).toISOString(),
      incomeReceivedThisWeek,
      billsDueNext7Days,
      billsDueNext7DaysTotal: sumCurrency(billsDueNext7Days.map((b) => b.amount)),
      spendingThisWeek,
      currentMonthPaidBills,
      availableUntilPayday: remainingBudget,
      remainingBudget,
      savingsProgress: {
        totalSaved,
        totalTarget,
        percentage: calculatePercentage(totalSaved, totalTarget),
        goalsCount: goals.length,
        completedGoalsCount,
      },
    });
  } catch (error) {
    next(error);
  }
}
