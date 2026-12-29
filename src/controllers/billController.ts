import { NextFunction, Request, Response } from 'express';
import { Bill, BillFrequency } from '../models/Bill';
import { Expense } from '../models/Expense';
import {
  handleValidationError,
  pickDefinedFields,
  requireUserId,
  requireValidId,
} from '../utils/controllerHelpers';
import {
  advanceBillDueDate,
  buildClampedUtcDate,
  isBillPaidForCurrentCycle,
  parseAndClampUtcDate,
  resolveEffectiveDateForMonth,
  resolveEffectiveNextDueDate,
  roundCurrency,
} from '../utils/financeUtils';

export function computeNextBillingCycle(
  dueDay: number,
  frequency: BillFrequency,
  now: Date = new Date(),
  currentDueDate?: Date,
): { nextDueDay: number; nextDueDate: Date } {
  const baseDate =
    currentDueDate ?? resolveEffectiveDateForMonth(dueDay, now.getUTCFullYear(), now.getUTCMonth());
  const nextDueDate = advanceBillDueDate(baseDate, dueDay, frequency, now);
  const nextDueDay =
    frequency === 'weekly' || frequency === 'biweekly' ? nextDueDate.getUTCDate() : dueDay;
  return { nextDueDay, nextDueDate };
}

const BILL_FIELDS = ['name', 'amount', 'dueDate', 'frequency', 'category', 'isPaid'] as const;

function normalizeBillPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...payload };
  if (normalized.amount !== undefined) {
    const num = Number(normalized.amount);
    if (Number.isFinite(num)) {
      normalized.amount = roundCurrency(num);
    }
  }
  return normalized;
}

/**
 * Lists all bills belonging to the authenticated user, including persisted/effective
 * `nextDueDate`, `effectiveDueDay`, `isOverdue`, and `isPaidForCurrentCycle`.
 */
export async function getBills(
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

    const bills = await Bill.find({ userId }).sort({ dueDate: 1, name: 1 });
    const payload = bills.map((bill) => {
      const effectiveDueDate = resolveEffectiveNextDueDate(bill, now);
      const effectiveDueDay = effectiveDueDate.getUTCDate();
      const isOverdue = !bill.isPaid && effectiveDueDate.getTime() < todayStartMs;
      const isPaidForCurrentCycle = isBillPaidForCurrentCycle(bill, effectiveDueDate, now);
      return {
        ...bill.toObject(),
        nextDueDate: effectiveDueDate.toISOString(),
        effectiveDueDay,
        effectiveDueDate: effectiveDueDate.toISOString(),
        isOverdue,
        isPaidForCurrentCycle,
      };
    });

    res.status(200).json(payload);
  } catch (error) {
    next(error);
  }
}

/**
 * Creates a new bill for the authenticated user and initializes `nextDueDate` at UTC midnight.
 * Accepts optional `nextDueDate` / `firstDueDate` (`YYYY-MM-DD`) and derives `dueDate` (1-31).
 * When only day `1-31` is supplied and that day has already passed in the current UTC month,
 * advances `initialNextDueDate` to the following month so new bills do not appear immediately overdue.
 */
export async function createBill(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const payload = normalizeBillPayload(pickDefinedFields(req.body, BILL_FIELDS));
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const todayStartMs = Date.UTC(year, month, now.getUTCDate());

    const rawExplicitDate = req.body?.nextDueDate ?? req.body?.firstDueDate;
    let initialNextDueDate: Date | undefined;

    if (rawExplicitDate !== undefined && rawExplicitDate !== null && rawExplicitDate !== '') {
      const parsedExplicit = parseAndClampUtcDate(rawExplicitDate);
      if (!parsedExplicit) {
        res.status(400).json({ message: 'Invalid nextDueDate value' });
        return;
      }
      initialNextDueDate = parsedExplicit;
      payload.dueDate = parsedExplicit.getUTCDate();
    } else {
      const dueDayNum = Number(payload.dueDate);
      if (Number.isInteger(dueDayNum) && dueDayNum >= 1 && dueDayNum <= 31) {
        const currentMonthCandidate = resolveEffectiveDateForMonth(dueDayNum, year, month);
        initialNextDueDate =
          currentMonthCandidate.getTime() < todayStartMs
            ? resolveEffectiveDateForMonth(dueDayNum, year, month + 1)
            : currentMonthCandidate;
      }
    }

    const bill = await Bill.create({
      ...payload,
      ...(initialNextDueDate ? { nextDueDate: initialNextDueDate } : {}),
      userId,
    });

    const effectiveDueDate = resolveEffectiveNextDueDate(bill, now);
    res.status(201).json({
      ...bill.toObject(),
      nextDueDate: effectiveDueDate.toISOString(),
      effectiveDueDay: effectiveDueDate.getUTCDate(),
      effectiveDueDate: effectiveDueDate.toISOString(),
      isPaidForCurrentCycle: false,
    });
  } catch (error) {
    if (handleValidationError(error, res)) return;
    next(error);
  }
}

/**
 * Updates a bill owned by the authenticated user and keeps `nextDueDate` in sync
 * when `nextDueDate`/`firstDueDate`, `dueDate`, or `frequency` changes.
 */
export async function updateBill(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const id = requireValidId(req.params.id, res);
    if (!id) return;

    const rawUpdates = pickDefinedFields(req.body, BILL_FIELDS);
    const rawExplicitDate = req.body?.nextDueDate ?? req.body?.firstDueDate;
    const hasExplicitDate =
      rawExplicitDate !== undefined && rawExplicitDate !== null && rawExplicitDate !== '';

    if (Object.keys(rawUpdates).length === 0 && !hasExplicitDate) {
      res.status(400).json({ message: 'No valid fields provided for update' });
      return;
    }

    let parsedExplicitDate: Date | null = null;
    if (hasExplicitDate) {
      parsedExplicitDate = parseAndClampUtcDate(rawExplicitDate);
      if (!parsedExplicitDate) {
        res.status(400).json({ message: 'Invalid nextDueDate value' });
        return;
      }
    }

    const updates = normalizeBillPayload(rawUpdates);
    const bill = await Bill.findOne({ _id: id, userId });

    if (!bill) {
      res.status(404).json({ message: 'Bill not found' });
      return;
    }

    const dueDateChanged =
      updates.dueDate !== undefined && Number(updates.dueDate) !== bill.dueDate;
    const frequencyChanged =
      updates.frequency !== undefined && updates.frequency !== bill.frequency;

    Object.assign(bill, updates);

    const now = new Date();
    if (parsedExplicitDate) {
      bill.nextDueDate = parsedExplicitDate;
      bill.dueDate = parsedExplicitDate.getUTCDate();
    } else if (dueDateChanged || frequencyChanged || !bill.nextDueDate) {
      const targetYear = bill.nextDueDate
        ? bill.nextDueDate.getUTCFullYear()
        : now.getUTCFullYear();
      const targetMonth = bill.nextDueDate
        ? bill.nextDueDate.getUTCMonth()
        : now.getUTCMonth();
      bill.nextDueDate = buildClampedUtcDate(targetYear, targetMonth, bill.dueDate);
    }

    await bill.save();

    const effectiveDueDate = resolveEffectiveNextDueDate(bill, now);
    res.status(200).json({
      ...bill.toObject(),
      nextDueDate: effectiveDueDate.toISOString(),
      effectiveDueDay: effectiveDueDate.getUTCDate(),
      effectiveDueDate: effectiveDueDate.toISOString(),
      isPaidForCurrentCycle: isBillPaidForCurrentCycle(bill, effectiveDueDate, now),
    });
  } catch (error) {
    if (handleValidationError(error, res)) return;
    next(error);
  }
}

/**
 * Deletes a bill owned by the authenticated user.
 */
export async function deleteBill(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const id = requireValidId(req.params.id, res);
    if (!id) return;

    const bill = await Bill.findOneAndDelete({ _id: id, userId });
    if (!bill) {
      res.status(404).json({ message: 'Bill not found' });
      return;
    }

    // Unlink any existing expenses created from this bill so historical expense records are preserved
    await Expense.updateMany({ billId: id, userId }, { $set: { billId: null } });

    res.status(200).json({ message: 'Bill deleted successfully' });
  } catch (error) {
    next(error);
  }
}

/**
 * Marks a bill owned by the authenticated user as paid or unpaid.
 * When marking as paid:
 *  1. Automatically creates a linked Expense document.
 *  2. Logs payment into bill.paymentHistory (with previousDueDate/previousDueDay) and updates lastPaidDate.
 *  3. For recurring bills, advances and persists bill.nextDueDate to the next billing cycle and resets isPaid to false.
 *  4. For one-time bills, sets isPaid to true.
 * When unmarking as unpaid / undoing:
 *  - Deletes the linked Expense, pops payment history, and restores previousDueDate, previousDueDay, and lastPaidDate.
 */
export async function markBillAsPaid(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const id = requireValidId(req.params.id, res);
    if (!id) return;

    const isMarkingPaid = typeof req.body?.isPaid === 'boolean' ? req.body.isPaid : true;
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const todayStartMs = Date.UTC(year, month, now.getUTCDate());

    if (isMarkingPaid) {
      // Atomically acquire a short-lived payment lock BEFORE creating any Expense so
      // concurrent double-click requests cannot create duplicate expenses.
      const lockWindowCutoff = new Date(now.getTime() - 30_000);
      const bill = await Bill.findOneAndUpdate(
        {
          _id: id,
          userId,
          $or: [
            { paymentLockAt: null },
            { paymentLockAt: { $exists: false } },
            { paymentLockAt: { $lt: lockWindowCutoff } },
          ],
        },
        { $set: { paymentLockAt: now } },
        { new: true },
      );

      if (!bill) {
        const exists = await Bill.findOne({ _id: id, userId });
        if (!exists) {
          res.status(404).json({ message: 'Bill not found' });
          return;
        }
        res.status(409).json({
          message: 'A payment for this bill is already being processed.',
          code: 'PAYMENT_IN_PROGRESS',
        });
        return;
      }

      let lockReleased = false;
      try {
        if (bill.frequency === 'one-time' && bill.isPaid) {
          res.status(409).json({
            message: 'This one-time bill has already been marked as paid.',
            code: 'ALREADY_PAID',
          });
          return;
        }

        const previousDueDate = resolveEffectiveNextDueDate(bill, now);
        const previousDueDay = bill.dueDate;
        const alreadyPaidForCycle = isBillPaidForCurrentCycle(bill, previousDueDate, now);

        if (
          bill.frequency !== 'one-time' &&
          alreadyPaidForCycle &&
          req.body?.confirmEarlyPayment !== true
        ) {
          res.status(409).json({
            message: 'This bill has already been paid for the current billing cycle.',
            code: 'ALREADY_PAID_FOR_CYCLE',
            nextDueDate: previousDueDate.toISOString(),
          });
          return;
        }

        const rawPaidDate = req.body?.paidDate;
        let paymentDate: Date;
        if (rawPaidDate !== undefined && rawPaidDate !== null && rawPaidDate !== '') {
          const parsedPaidDate = parseAndClampUtcDate(rawPaidDate);
          if (!parsedPaidDate) {
            res.status(400).json({ message: 'Invalid paidDate value' });
            return;
          }
          paymentDate = parsedPaidDate;
        } else {
          paymentDate = new Date(todayStartMs);
        }

        // 1. Create linked Expense using canonical UTC-midnight paymentDate
        const expense = await Expense.create({
          userId,
          billId: bill._id,
          amount: bill.amount,
          category: bill.category || 'Bills',
          description: bill.name,
          date: paymentDate,
        });

        try {
          // 2. Record payment history (with Undo snapshot) and lastPaidDate using the same paymentDate
          bill.lastPaidDate = paymentDate;
          if (!bill.paymentHistory) {
            bill.paymentHistory = [];
          }
          bill.paymentHistory.push({
            paidAt: paymentDate,
            amount: bill.amount,
            expenseId: expense._id,
            previousDueDate,
            previousDueDay,
          });

          let rolledForward = false;
          let nextDueDate: Date = previousDueDate;

          // 3. Recurring roll-forward vs one-time
          if (bill.frequency !== 'one-time') {
            const { nextDueDay, nextDueDate: computedNextDate } = computeNextBillingCycle(
              bill.dueDate,
              bill.frequency,
              now,
              previousDueDate,
            );
            // Preserve original anchor day for monthly/yearly (e.g. 31st stays 31st across Feb);
            // update dueDate only for weekly/biweekly cycles.
            bill.dueDate = nextDueDay;
            bill.nextDueDate = computedNextDate;
            bill.isPaid = false; // Reset for next cycle
            nextDueDate = computedNextDate;
            rolledForward = true;
          } else {
            bill.nextDueDate = previousDueDate;
            bill.isPaid = true;
          }

          bill.paymentLockAt = null;
          await bill.save();
          lockReleased = true;

          const effectiveDueDate = resolveEffectiveNextDueDate(bill, now);
          const effectiveDueDay = effectiveDueDate.getUTCDate();
          const isOverdue = !bill.isPaid && effectiveDueDate.getTime() < todayStartMs;
          const isPaidForCurrentCycle = isBillPaidForCurrentCycle(bill, effectiveDueDate, now);

          res.status(200).json({
            ...bill.toObject(),
            effectiveDueDay,
            effectiveDueDate: effectiveDueDate.toISOString(),
            isOverdue,
            isPaidForCurrentCycle,
            rolledForward,
            nextDueDate: nextDueDate.toISOString(),
            message: rolledForward
              ? `Bill paid, recorded in Expenses, and rolled forward to next due date.`
              : 'Bill marked as paid and recorded in Expenses.',
          });
          return;
        } catch (saveError) {
          // Clean up orphaned linked expense if bill persistence fails
          await Expense.deleteOne({ _id: expense._id, userId }).catch(() => {});
          throw saveError;
        }
      } finally {
        if (!lockReleased) {
          await Bill.updateOne({ _id: id, userId }, { $set: { paymentLockAt: null } }).catch(
            () => {},
          );
        }
      }
    } else {
      const bill = await Bill.findOne({ _id: id, userId });
      if (!bill) {
        res.status(404).json({ message: 'Bill not found' });
        return;
      }
      // Unmarking as paid / undoing payment
      const hasHistory = Array.isArray(bill.paymentHistory) && bill.paymentHistory.length > 0;
      if (!bill.isPaid && !bill.lastPaidDate && !hasHistory) {
        res.status(400).json({ message: 'No recorded payment to undo for this bill.' });
        return;
      }

      let expenseIdToDelete: unknown = null;
      let shouldFallbackDeleteLatest = false;

      bill.isPaid = false;

      if (hasHistory && bill.paymentHistory) {
        const lastPayment = bill.paymentHistory.pop();
        if (lastPayment?.expenseId) {
          expenseIdToDelete = lastPayment.expenseId;
        } else {
          shouldFallbackDeleteLatest = true;
        }

        if (bill.frequency !== 'one-time' && typeof lastPayment?.previousDueDay === 'number') {
          bill.dueDate = lastPayment.previousDueDay;
        }

        if (lastPayment?.previousDueDate) {
          bill.nextDueDate = new Date(lastPayment.previousDueDate);
        } else if (bill.frequency !== 'one-time') {
          bill.nextDueDate = resolveEffectiveDateForMonth(bill.dueDate, year, month);
        }

        bill.lastPaidDate =
          bill.paymentHistory.length > 0
            ? bill.paymentHistory[bill.paymentHistory.length - 1].paidAt
            : null;
      } else {
        // Legacy paid bill with no paymentHistory entry
        shouldFallbackDeleteLatest = true;
        if (bill.frequency !== 'one-time') {
          bill.nextDueDate = resolveEffectiveDateForMonth(bill.dueDate, year, month);
        }
        bill.lastPaidDate = null;
      }

      // Persist bill state BEFORE deleting the linked Expense to avoid orphaned paymentHistory references
      await bill.save();

      if (expenseIdToDelete) {
        await Expense.deleteOne({ _id: expenseIdToDelete, userId });
      } else if (shouldFallbackDeleteLatest) {
        const latestExpense = await Expense.findOne({ billId: bill._id, userId }).sort({
          date: -1,
          createdAt: -1,
        });
        if (latestExpense) {
          await Expense.deleteOne({ _id: latestExpense._id, userId });
        }
      }

      const effectiveDueDate = resolveEffectiveNextDueDate(bill, now);
      const effectiveDueDay = effectiveDueDate.getUTCDate();
      const isOverdue = !bill.isPaid && effectiveDueDate.getTime() < todayStartMs;
      const isPaidForCurrentCycle = isBillPaidForCurrentCycle(bill, effectiveDueDate, now);

      res.status(200).json({
        ...bill.toObject(),
        nextDueDate: effectiveDueDate.toISOString(),
        effectiveDueDay,
        effectiveDueDate: effectiveDueDate.toISOString(),
        isOverdue,
        isPaidForCurrentCycle,
        message: 'Bill payment undone and expense removed.',
      });
      return;
    }
  } catch (error) {
    next(error);
  }
}
