import { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Bill, IBill } from '../models/Bill';
import { CategoryBudget } from '../models/CategoryBudget';
import { Goal } from '../models/Goal';
import { IIncome, Income, PaySchedule } from '../models/Income';
import {
  ICategoryAllocation,
  IPaycheckPlan,
  IReservedBillSnapshot,
  PaycheckPlan,
} from '../models/PaycheckPlan';
import {
  handleValidationError,
  requireUserId,
  requireValidId,
} from '../utils/controllerHelpers';
import {
  fromCents,
  parseAndClampUtcDate,
  resolveEffectiveNextDueDate,
  resolveFollowingPayDateMs,
  resolveNextPayDateMs,
  roundCurrency,
  sumCurrency,
  toCents,
} from '../utils/financeUtils';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const CADENCE_DIVISORS: Record<PaySchedule, number> = {
  weekly: 4,
  biweekly: 2,
  'twice-monthly': 2,
  monthly: 1,
  irregular: 1,
};

const DEFAULT_CATEGORIES = [
  { name: 'Groceries', amount: 0 },
  { name: 'Gas / Transportation', amount: 0 },
  { name: 'Kids & Family', amount: 0 },
  { name: 'Household Essentials', amount: 0 },
];

/**
 * Reconciles live Bill `nextDueDate` and `dueDate` onto a saved PaycheckPlan's
 * `reservedBills` snapshot when the plan's `payDate` is today or in the future.
 * Strictly preserves the user's saved `selected`, `amount`, category/savings/personal
 * allocations, and `notes`. Historical plans (`payDate < todayStartMs`) are left untouched.
 */
function reconcilePlanWithLiveBills(
  plan: IPaycheckPlan,
  liveBillsById: ReadonlyMap<string, IBill>,
  todayStartMs: number,
  now: Date,
) {
  const obj = plan.toObject();
  const planPayDate = new Date(plan.payDate);
  const planPayDayMs = Date.UTC(
    planPayDate.getUTCFullYear(),
    planPayDate.getUTCMonth(),
    planPayDate.getUTCDate(),
  );

  if (
    planPayDayMs < todayStartMs ||
    !Array.isArray(obj.reservedBills) ||
    obj.reservedBills.length === 0
  ) {
    return obj;
  }

  obj.reservedBills = obj.reservedBills.map((item: IReservedBillSnapshot) => {
    const billIdStr = item.billId ? String(item.billId) : '';
    const liveBill = billIdStr ? liveBillsById.get(billIdStr) : undefined;
    if (!liveBill) return item;

    const liveEffectiveDueDate = resolveEffectiveNextDueDate(liveBill, now);
    return {
      ...item,
      dueDate: liveBill.dueDate,
      nextDueDate: liveEffectiveDueDate,
    };
  });

  return obj;
}

function getUtcDayBounds(date: Date): { startOfDay: Date; endOfDay: Date } {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  return {
    startOfDay: new Date(Date.UTC(y, m, d, 0, 0, 0, 0)),
    endOfDay: new Date(Date.UTC(y, m, d, 23, 59, 59, 999)),
  };
}

/**
 * Selects the user's primary income source for paycheck planning.
 * Prefers active recurring incomes over past irregular records.
 */
function selectPrimaryIncome(incomes: readonly IIncome[], todayStartMs: number): IIncome | null {
  if (incomes.length === 0) return null;

  const recurring = incomes.filter((inc) => inc.paySchedule !== 'irregular');
  if (recurring.length > 0) {
    return [...recurring].sort(
      (a, b) => resolveNextPayDateMs(a, todayStartMs) - resolveNextPayDateMs(b, todayStartMs),
    )[0];
  }

  const upcomingIrregular = incomes
    .filter((inc) => resolveNextPayDateMs(inc, todayStartMs) >= todayStartMs)
    .sort((a, b) => resolveNextPayDateMs(a, todayStartMs) - resolveNextPayDateMs(b, todayStartMs));
  if (upcomingIrregular.length > 0) {
    return upcomingIrregular[0];
  }

  return [...incomes].sort((a, b) => b.nextPayDate.getTime() - a.nextPayDate.getTime())[0];
}

function parseNonNegativeAmount(
  value: unknown,
  fieldLabel: string,
  res: Response,
): number | null {
  if (value === undefined || value === null || value === '') return 0;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    res.status(400).json({ message: `${fieldLabel} must be a valid non-negative number` });
    return null;
  }
  return roundCurrency(num);
}

function parseCategoryAllocations(
  raw: unknown,
  res: Response,
): ICategoryAllocation[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    res.status(400).json({ message: 'categoryAllocations must be an array' });
    return null;
  }

  const sanitized: ICategoryAllocation[] = [];
  for (const item of raw as Array<{ name?: unknown; amount?: unknown }>) {
    const rawAmount = item?.amount === undefined || item?.amount === '' ? 0 : Number(item.amount);
    if (!Number.isFinite(rawAmount) || rawAmount < 0) {
      res.status(400).json({ message: 'Category allocation amounts must be non-negative numbers' });
      return null;
    }
    sanitized.push({
      name: String(item?.name || '').trim() || 'Category',
      amount: roundCurrency(rawAmount),
    });
  }
  return sanitized;
}

function parseReservedBillsSnapshot(
  raw: unknown,
  res: Response,
): IReservedBillSnapshot[] | null {
  if (!Array.isArray(raw)) {
    res.status(400).json({ message: 'reservedBills must be an array' });
    return null;
  }

  const sanitized: IReservedBillSnapshot[] = [];
  for (const item of raw as Array<Record<string, unknown>>) {
    const rawAmount = item?.amount === undefined || item?.amount === '' ? 0 : Number(item.amount);
    if (!Number.isFinite(rawAmount) || rawAmount < 0) {
      res.status(400).json({ message: 'Reserved bill amounts must be non-negative numbers' });
      return null;
    }

    const entry: IReservedBillSnapshot = {
      name: String(item?.name || '').trim() || 'Bill',
      amount: roundCurrency(rawAmount),
      selected: item?.selected === undefined ? true : Boolean(item.selected),
    };

    const rawBillId = item?.billId ?? item?._id;
    if (typeof rawBillId === 'string' && mongoose.Types.ObjectId.isValid(rawBillId)) {
      entry.billId = new mongoose.Types.ObjectId(rawBillId);
    } else if (rawBillId instanceof mongoose.Types.ObjectId) {
      entry.billId = rawBillId;
    }

    if (typeof item?.category === 'string' && item.category.trim()) {
      entry.category = item.category.trim();
    }

    if (item?.dueDate !== undefined && item?.dueDate !== null && item?.dueDate !== '') {
      const dueDay = Number(item.dueDate);
      if (Number.isInteger(dueDay) && dueDay >= 1 && dueDay <= 31) {
        entry.dueDate = dueDay;
      }
    }

    if (item?.nextDueDate !== undefined && item?.nextDueDate !== null && item?.nextDueDate !== '') {
      const parsedNextDue = parseAndClampUtcDate(item.nextDueDate);
      if (parsedNextDue) {
        entry.nextDueDate = parsedNextDue;
      }
    }

    sanitized.push(entry);
  }

  return sanitized;
}

function computeAuthoritativeRemaining(
  paycheckAmount: number,
  reservedBillsTotal: number,
  categoryAllocations: readonly ICategoryAllocation[],
  savingsAllocation: number,
  personalSpending: number,
  res: Response,
): number | null {
  const paycheckCents = toCents(paycheckAmount);
  const billsCents = toCents(reservedBillsTotal);
  const categoriesCents = categoryAllocations.reduce((sum, c) => sum + toCents(c.amount), 0);
  const savingsCents = toCents(savingsAllocation);
  const personalCents = toCents(personalSpending);

  const allocatedCents = billsCents + categoriesCents + savingsCents + personalCents;
  if (allocatedCents > paycheckCents) {
    res.status(400).json({
      message: 'Total allocations exceed your paycheck amount. Please reduce allocations so you are not over-budget.',
      allocated: fromCents(allocatedCents),
      paycheckAmount: fromCents(paycheckCents),
    });
    return null;
  }

  return fromCents(paycheckCents - allocatedCents);
}

/**
 * Calculates smart suggested allocations for the user's active/upcoming paycheck.
 */
export async function getPaycheckPlanSuggestion(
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

    const [incomes, allBills, categoryBudgets, goals] = await Promise.all([
      Income.find({ userId }).sort({ nextPayDate: 1 }),
      Bill.find({ userId }).sort({ dueDate: 1, name: 1 }),
      CategoryBudget.find({ userId }).sort({ name: 1 }),
      Goal.find({ userId }),
    ]);

    const rawPayDateQuery =
      typeof req.query.payDate === 'string' ? req.query.payDate.trim() : '';
    const parsedQueryPayDate = rawPayDateQuery ? parseAndClampUtcDate(rawPayDateQuery) : null;
    if (rawPayDateQuery && !parsedQueryPayDate) {
      res.status(400).json({ message: 'Invalid payDate query parameter' });
      return;
    }

    const primaryIncome = selectPrimaryIncome(incomes, todayStartMs);
    const paycheckAmount = primaryIncome ? roundCurrency(primaryIncome.amount) : 0;
    const paySchedule: PaySchedule = primaryIncome ? primaryIncome.paySchedule : 'biweekly';
    const defaultNextPayDateMs = primaryIncome
      ? resolveNextPayDateMs(primaryIncome, todayStartMs)
      : todayStartMs;
    const payDateMs = parsedQueryPayDate ? parsedQueryPayDate.getTime() : defaultNextPayDateMs;
    const payDate = new Date(payDateMs);
    const followingPayDateMs = resolveFollowingPayDateMs(primaryIncome, payDateMs);
    const coverageEndMs = Math.max(payDateMs, followingPayDateMs - MS_PER_DAY);
    const coverageEndDate = new Date(coverageEndMs);
    const followingPayDate = new Date(followingPayDateMs);
    const cadenceDivisor = CADENCE_DIVISORS[paySchedule] ?? 2;

    const { startOfDay, endOfDay } = getUtcDayBounds(payDate);
    const existingPlanDoc = await PaycheckPlan.findOne({
      userId,
      payDate: { $gte: startOfDay, $lte: endOfDay },
    }).sort({ createdAt: -1 });
    const liveBillsById = new Map<string, IBill>(
      allBills.map((b) => [b._id.toString(), b]),
    );
    const existingPlan = existingPlanDoc
      ? reconcilePlanWithLiveBills(existingPlanDoc, liveBillsById, todayStartMs, now)
      : null;

    // 1. Reserved unpaid bills due within this paycheck's coverage window (through day before following payday)
    //    Also captures any still-unpaid overdue/pre-payday bills (dueMs <= coverageEndMs), while excluding
    //    bills already paid and rolled forward into a future cycle (dueMs > coverageEndMs).
    const unpaidBills = allBills.filter((bill) => !bill.isPaid);
    const reservedBills = unpaidBills
      .map((bill) => {
        const effectiveDueDate = resolveEffectiveNextDueDate(bill, now);
        const dueMs = effectiveDueDate.getTime();
        const isOverdue = dueMs < todayStartMs;
        return {
          _id: bill._id,
          name: bill.name,
          amount: roundCurrency(bill.amount),
          category: bill.category,
          dueDate: bill.dueDate,
          nextDueDate: effectiveDueDate.toISOString(),
          isOverdue,
          dueMs,
        };
      })
      .filter((item) => item.dueMs <= coverageEndMs)
      .sort((a, b) => a.dueMs - b.dueMs)
      .map((item) => ({
        _id: item._id,
        name: item.name,
        amount: item.amount,
        category: item.category,
        dueDate: item.dueDate,
        nextDueDate: item.nextDueDate,
        isOverdue: item.isOverdue,
      }));

    const reservedBillsTotal = sumCurrency(reservedBills.map((b) => b.amount));

    // 2. Category Allocations (scaled by cadence divisor)
    let categoryAllocations: Array<{ name: string; amount: number }> = [];

    if (categoryBudgets.length > 0) {
      categoryAllocations = categoryBudgets.map((cb) => {
        const target = cb.monthlyTarget || 0;
        const perPaycheck = roundCurrency(target / cadenceDivisor);
        return {
          name: cb.name,
          amount: perPaycheck,
        };
      });
    } else {
      categoryAllocations = DEFAULT_CATEGORIES.map((c) => ({
        name: c.name,
        amount: roundCurrency(c.amount),
      }));
    }

    const categoriesTotal = sumCurrency(categoryAllocations.map((c) => c.amount));

    // 3. Savings Allocation (scaled by cadence divisor)
    const monthlySavingsTarget = goals.reduce((sum, g) => {
      const contrib = typeof g.monthlyContribution === 'number' && g.monthlyContribution > 0
        ? g.monthlyContribution
        : (g.targetAmount && g.targetAmount > 0 ? g.targetAmount / 12 : 0);
      return sum + contrib;
    }, 0);

    const savingsAllocation = roundCurrency(monthlySavingsTarget / cadenceDivisor);

    // 4. Safe Buffer / Personal Spending & Unallocated
    const committedCents =
      toCents(reservedBillsTotal) + toCents(categoriesTotal) + toCents(savingsAllocation);
    const availableCents = toCents(paycheckAmount) - committedCents;

    const personalSpending = availableCents > 0 ? fromCents(availableCents) : 0;
    const remainingUnallocated = fromCents(
      toCents(paycheckAmount) - committedCents - toCents(personalSpending),
    );

    res.status(200).json({
      income: primaryIncome
        ? {
            _id: primaryIncome._id,
            sourceName: primaryIncome.sourceName,
            amount: primaryIncome.amount,
            paySchedule: primaryIncome.paySchedule,
            nextPayDate: payDate.toISOString(),
          }
        : null,
      paycheckAmount,
      payDate: payDate.toISOString(),
      coverageStart: payDate.toISOString(),
      coverageEnd: coverageEndDate.toISOString(),
      followingPayDate: followingPayDate.toISOString(),
      paySchedule,
      reservedBills,
      reservedBillsTotal,
      categoryAllocations,
      savingsAllocation,
      personalSpending,
      remainingUnallocated,
      existingPlan: existingPlan ?? null,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Saves a finalized or adjusted paycheck plan to MongoDB.
 */
export async function createPaycheckPlan(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const {
      incomeId,
      payDate,
      paycheckAmount,
      reservedBillsTotal,
      reservedBills,
      categoryAllocations,
      savingsAllocation,
      personalSpending,
      notes,
    } = req.body ?? {};

    if (
      paycheckAmount === undefined ||
      !Number.isFinite(Number(paycheckAmount)) ||
      Number(paycheckAmount) <= 0
    ) {
      res.status(400).json({ message: 'Paycheck amount must be greater than $0' });
      return;
    }
    const normalizedPaycheckAmount = roundCurrency(Number(paycheckAmount));

    let validatedIncomeId: string | undefined;
    if (incomeId !== undefined && incomeId !== null && incomeId !== '') {
      const validId = requireValidId(String(incomeId), res);
      if (!validId) return;
      validatedIncomeId = validId;
    }

    let targetPayDate: Date;
    if (payDate !== undefined && payDate !== null && payDate !== '') {
      const parsedDate = parseAndClampUtcDate(payDate);
      if (!parsedDate) {
        res.status(400).json({ message: 'Invalid payDate value' });
        return;
      }
      targetPayDate = parsedDate;
    } else {
      const now = new Date();
      targetPayDate = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      );
    }

    let sanitizedReservedBills: IReservedBillSnapshot[] | undefined;
    if (reservedBills !== undefined) {
      const parsedBills = parseReservedBillsSnapshot(reservedBills, res);
      if (!parsedBills) return;
      sanitizedReservedBills = parsedBills;
    }

    let normalizedReservedBillsTotal: number | null;
    if (reservedBillsTotal !== undefined && reservedBillsTotal !== null && reservedBillsTotal !== '') {
      normalizedReservedBillsTotal = parseNonNegativeAmount(
        reservedBillsTotal,
        'Reserved bills total',
        res,
      );
      if (normalizedReservedBillsTotal === null) return;
    } else if (sanitizedReservedBills) {
      normalizedReservedBillsTotal = sumCurrency(
        sanitizedReservedBills.filter((b) => b.selected).map((b) => b.amount),
      );
    } else {
      normalizedReservedBillsTotal = 0;
    }

    const sanitizedCategories = parseCategoryAllocations(categoryAllocations, res);
    if (!sanitizedCategories) return;

    const normalizedSavings = parseNonNegativeAmount(savingsAllocation, 'Savings allocation', res);
    if (normalizedSavings === null) return;

    const normalizedPersonal = parseNonNegativeAmount(personalSpending, 'Personal spending', res);
    if (normalizedPersonal === null) return;

    const computedRemaining = computeAuthoritativeRemaining(
      normalizedPaycheckAmount,
      normalizedReservedBillsTotal,
      sanitizedCategories,
      normalizedSavings,
      normalizedPersonal,
      res,
    );
    if (computedRemaining === null) return;

    const normalizedNotes = typeof notes === 'string' ? notes.trim() : '';

    const { startOfDay, endOfDay } = getUtcDayBounds(targetPayDate);

    // If a plan already exists for this user and this calendar day, update the latest one to prevent duplicates
    const existingPlan = await PaycheckPlan.findOne({
      userId,
      payDate: { $gte: startOfDay, $lte: endOfDay },
    }).sort({ createdAt: -1 });

    if (existingPlan) {
      if (validatedIncomeId) {
        existingPlan.incomeId = validatedIncomeId as unknown as typeof existingPlan.incomeId;
      }
      existingPlan.payDate = targetPayDate;
      existingPlan.paycheckAmount = normalizedPaycheckAmount;
      existingPlan.reservedBillsTotal = normalizedReservedBillsTotal;
      if (sanitizedReservedBills !== undefined) {
        existingPlan.reservedBills = sanitizedReservedBills;
      }
      existingPlan.categoryAllocations = sanitizedCategories;
      existingPlan.savingsAllocation = normalizedSavings;
      existingPlan.personalSpending = normalizedPersonal;
      existingPlan.remainingUnallocated = computedRemaining;
      if (notes !== undefined) {
        existingPlan.notes = normalizedNotes;
      }

      await existingPlan.save();
      res.status(200).json(existingPlan);
      return;
    }

    const plan = await PaycheckPlan.create({
      userId,
      incomeId: validatedIncomeId,
      payDate: targetPayDate,
      paycheckAmount: normalizedPaycheckAmount,
      reservedBillsTotal: normalizedReservedBillsTotal,
      ...(sanitizedReservedBills !== undefined ? { reservedBills: sanitizedReservedBills } : {}),
      categoryAllocations: sanitizedCategories,
      savingsAllocation: normalizedSavings,
      personalSpending: normalizedPersonal,
      remainingUnallocated: computedRemaining,
      notes: normalizedNotes,
    });

    res.status(201).json(plan);
  } catch (error) {
    if (handleValidationError(error, res)) return;
    next(error);
  }
}

/**
 * Retrieves a single saved paycheck plan owned by the authenticated user.
 */
export async function getPaycheckPlanById(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const id = requireValidId(req.params.id, res);
    if (!id) return;

    const plan = await PaycheckPlan.findOne({ _id: id, userId });
    if (!plan) {
      res.status(404).json({ message: 'Paycheck plan not found' });
      return;
    }

    const now = new Date();
    const todayStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const planPayDayMs = Date.UTC(
      plan.payDate.getUTCFullYear(),
      plan.payDate.getUTCMonth(),
      plan.payDate.getUTCDate(),
    );

    if (
      planPayDayMs >= todayStartMs &&
      Array.isArray(plan.reservedBills) &&
      plan.reservedBills.length > 0
    ) {
      const liveBills = await Bill.find({ userId });
      const liveBillsById = new Map<string, IBill>(
        liveBills.map((b) => [b._id.toString(), b]),
      );
      res.status(200).json(reconcilePlanWithLiveBills(plan, liveBillsById, todayStartMs, now));
      return;
    }

    res.status(200).json(plan);
  } catch (error) {
    if (handleValidationError(error, res)) return;
    next(error);
  }
}

/**
 * Updates an existing saved paycheck plan owned by the authenticated user.
 */
export async function updatePaycheckPlan(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const id = requireValidId(req.params.id, res);
    if (!id) return;

    const plan = await PaycheckPlan.findOne({ _id: id, userId });
    if (!plan) {
      res.status(404).json({ message: 'Paycheck plan not found' });
      return;
    }

    const {
      incomeId,
      payDate,
      paycheckAmount,
      reservedBillsTotal,
      reservedBills,
      categoryAllocations,
      savingsAllocation,
      personalSpending,
      notes,
    } = req.body ?? {};

    let nextPaycheckAmount = roundCurrency(plan.paycheckAmount);
    if (paycheckAmount !== undefined) {
      if (!Number.isFinite(Number(paycheckAmount)) || Number(paycheckAmount) <= 0) {
        res.status(400).json({ message: 'Paycheck amount must be greater than $0' });
        return;
      }
      nextPaycheckAmount = roundCurrency(Number(paycheckAmount));
    }

    if (incomeId !== undefined) {
      if (incomeId === null || incomeId === '') {
        plan.incomeId = undefined;
      } else {
        const validId = requireValidId(String(incomeId), res);
        if (!validId) return;
        plan.incomeId = validId as unknown as typeof plan.incomeId;
      }
    }

    if (payDate !== undefined) {
      const parsedDate = parseAndClampUtcDate(payDate);
      if (!parsedDate) {
        res.status(400).json({ message: 'Invalid payDate value' });
        return;
      }

      const { startOfDay, endOfDay } = getUtcDayBounds(parsedDate);
      const conflictingPlan = await PaycheckPlan.findOne({
        userId,
        _id: { $ne: id },
        payDate: { $gte: startOfDay, $lte: endOfDay },
      });
      if (conflictingPlan) {
        res.status(409).json({
          message: 'Another paycheck plan already exists for this pay date.',
          code: 'DUPLICATE_PAY_DATE',
          existingPlanId: conflictingPlan._id,
        });
        return;
      }

      plan.payDate = parsedDate;
    }

    let nextReservedBills = plan.reservedBills;
    if (reservedBills !== undefined) {
      const parsedBills = parseReservedBillsSnapshot(reservedBills, res);
      if (!parsedBills) return;
      nextReservedBills = parsedBills;
    }

    let nextReservedBillsTotal = roundCurrency(plan.reservedBillsTotal);
    if (reservedBillsTotal !== undefined && reservedBillsTotal !== null && reservedBillsTotal !== '') {
      const parsedBillsTotal = parseNonNegativeAmount(
        reservedBillsTotal,
        'Reserved bills total',
        res,
      );
      if (parsedBillsTotal === null) return;
      nextReservedBillsTotal = parsedBillsTotal;
    } else if (reservedBills !== undefined && nextReservedBills) {
      nextReservedBillsTotal = sumCurrency(
        nextReservedBills.filter((b) => b.selected).map((b) => b.amount),
      );
    }

    let nextCategories: ICategoryAllocation[] = plan.categoryAllocations;
    if (categoryAllocations !== undefined) {
      const parsedCategories = parseCategoryAllocations(categoryAllocations, res);
      if (!parsedCategories) return;
      nextCategories = parsedCategories;
    }

    let nextSavings = roundCurrency(plan.savingsAllocation);
    if (savingsAllocation !== undefined) {
      const parsedSavings = parseNonNegativeAmount(savingsAllocation, 'Savings allocation', res);
      if (parsedSavings === null) return;
      nextSavings = parsedSavings;
    }

    let nextPersonal = roundCurrency(plan.personalSpending);
    if (personalSpending !== undefined) {
      const parsedPersonal = parseNonNegativeAmount(personalSpending, 'Personal spending', res);
      if (parsedPersonal === null) return;
      nextPersonal = parsedPersonal;
    }

    const computedRemaining = computeAuthoritativeRemaining(
      nextPaycheckAmount,
      nextReservedBillsTotal,
      nextCategories,
      nextSavings,
      nextPersonal,
      res,
    );
    if (computedRemaining === null) return;

    plan.paycheckAmount = nextPaycheckAmount;
    plan.reservedBillsTotal = nextReservedBillsTotal;
    if (reservedBills !== undefined) {
      plan.reservedBills = nextReservedBills;
    }
    plan.categoryAllocations = nextCategories;
    plan.savingsAllocation = nextSavings;
    plan.personalSpending = nextPersonal;
    plan.remainingUnallocated = computedRemaining;
    if (notes !== undefined) {
      plan.notes = typeof notes === 'string' ? notes.trim() : '';
    }

    await plan.save();
    res.status(200).json(plan);
  } catch (error) {
    if (handleValidationError(error, res)) return;
    next(error);
  }
}

/**
 * Deletes a saved paycheck plan by ID.
 */
export async function deletePaycheckPlan(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const id = requireValidId(req.params.id, res);
    if (!id) return;

    const plan = await PaycheckPlan.findOneAndDelete({ _id: id, userId });
    if (!plan) {
      res.status(404).json({ message: 'Paycheck plan not found' });
      return;
    }

    res.status(200).json({ message: 'Paycheck plan deleted successfully', id });
  } catch (error) {
    if (handleValidationError(error, res)) return;
    next(error);
  }
}

/**
 * Retrieves the user's saved paycheck plans, sorted most recent first.
 */
export async function getPaycheckPlans(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const plans = await PaycheckPlan.find({ userId }).sort({ createdAt: -1 }).limit(20);
    const now = new Date();
    const todayStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

    const hasFutureWithBills = plans.some((p) => {
      const pDayMs = Date.UTC(
        p.payDate.getUTCFullYear(),
        p.payDate.getUTCMonth(),
        p.payDate.getUTCDate(),
      );
      return pDayMs >= todayStartMs && Array.isArray(p.reservedBills) && p.reservedBills.length > 0;
    });

    if (hasFutureWithBills) {
      const liveBills = await Bill.find({ userId });
      const liveBillsById = new Map<string, IBill>(
        liveBills.map((b) => [b._id.toString(), b]),
      );
      res
        .status(200)
        .json(plans.map((p) => reconcilePlanWithLiveBills(p, liveBillsById, todayStartMs, now)));
      return;
    }

    res.status(200).json(plans);
  } catch (error) {
    next(error);
  }
}
