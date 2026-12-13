import { NextFunction, Request, Response } from 'express';
import { Bill } from '../models/Bill';
import { Expense } from '../models/Expense';
import {
  handleValidationError,
  pickDefinedFields,
  requireUserId,
  requireValidId,
} from '../utils/controllerHelpers';
import {
  parseAndClampUtcDate,
  resolveEffectiveDateForMonth,
  roundCurrency,
} from '../utils/financeUtils';

const EXPENSE_FIELDS = ['description', 'amount', 'category', 'date', 'note'] as const;

function normalizeExpensePayload(payload: Record<string, unknown>): {
  normalized: Record<string, unknown>;
  error?: string;
} {
  const normalized = { ...payload };
  if (normalized.amount !== undefined) {
    const num = Number(normalized.amount);
    if (
      normalized.amount === '' ||
      normalized.amount === null ||
      !Number.isFinite(num) ||
      num <= 0
    ) {
      return { normalized, error: 'Expense amount must be a valid number greater than $0' };
    }
    normalized.amount = roundCurrency(num);
  }
  if (normalized.date !== undefined) {
    const parsedDate = parseAndClampUtcDate(normalized.date);
    if (!parsedDate) {
      return { normalized, error: 'Invalid expense date value' };
    }
    normalized.date = parsedDate;
  }
  return { normalized };
}

/**
 * Lists all expense records belonging to the authenticated user.
 */
export async function getExpenses(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const expenses = await Expense.find({ userId }).sort({ date: -1 });
    res.status(200).json(expenses);
  } catch (error) {
    next(error);
  }
}

/**
 * Retrieves a single expense record owned by the authenticated user.
 */
export async function getExpenseById(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const id = requireValidId(req.params.id, res);
    if (!id) return;

    const expense = await Expense.findOne({ _id: id, userId });
    if (!expense) {
      res.status(404).json({ message: 'Expense record not found' });
      return;
    }

    res.status(200).json(expense);
  } catch (error) {
    next(error);
  }
}

/**
 * Creates a new expense record for the authenticated user.
 */
export async function createExpense(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const { normalized: payload, error: validationError } = normalizeExpensePayload(
      pickDefinedFields(req.body, EXPENSE_FIELDS),
    );
    if (validationError) {
      res.status(400).json({ message: validationError });
      return;
    }
    const expense = await Expense.create({ ...payload, userId });

    res.status(201).json(expense);
  } catch (error) {
    if (handleValidationError(error, res)) return;
    next(error);
  }
}

/**
 * Updates an expense record owned by the authenticated user.
 */
export async function updateExpense(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const id = requireValidId(req.params.id, res);
    if (!id) return;

    const rawUpdates = pickDefinedFields(req.body, EXPENSE_FIELDS);
    if (Object.keys(rawUpdates).length === 0) {
      res.status(400).json({ message: 'No valid fields provided for update' });
      return;
    }

    const { normalized: updates, error: validationError } = normalizeExpensePayload(rawUpdates);
    if (validationError) {
      res.status(400).json({ message: validationError });
      return;
    }

    const expense = await Expense.findOneAndUpdate(
      { _id: id, userId },
      { $set: updates },
      { new: true, runValidators: true },
    );

    if (!expense) {
      res.status(404).json({ message: 'Expense record not found' });
      return;
    }

    // Sync linked bill's paymentHistory (and lastPaidDate if most recent) when amount or date changes
    if (expense.billId && (updates.amount !== undefined || updates.date !== undefined)) {
      const bill = await Bill.findOne({ _id: expense.billId, userId });
      if (bill && Array.isArray(bill.paymentHistory)) {
        const matchIdx = bill.paymentHistory.findIndex(
          (entry) => entry.expenseId && entry.expenseId.toString() === expense._id.toString(),
        );
        if (matchIdx !== -1) {
          if (updates.amount !== undefined) {
            bill.paymentHistory[matchIdx].amount = expense.amount;
          }
          if (updates.date !== undefined) {
            bill.paymentHistory[matchIdx].paidAt = expense.date;
            if (matchIdx === bill.paymentHistory.length - 1) {
              bill.lastPaidDate = expense.date;
            }
          }
          await bill.save();
        }
      }
    }

    res.status(200).json(expense);
  } catch (error) {
    if (handleValidationError(error, res)) return;
    next(error);
  }
}

/**
 * Deletes an expense record owned by the authenticated user.
 * If the expense was auto-created from a bill payment (`expense.billId`), removes the matching
 * paymentHistory entry and rolls back the bill's cycle if it was the most recent payment.
 */
export async function deleteExpense(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const id = requireValidId(req.params.id, res);
    if (!id) return;

    const expense = await Expense.findOneAndDelete({ _id: id, userId });
    if (!expense) {
      res.status(404).json({ message: 'Expense record not found' });
      return;
    }

    if (expense.billId) {
      const bill = await Bill.findOne({ _id: expense.billId, userId });
      if (bill) {
        const now = new Date();
        const history = Array.isArray(bill.paymentHistory) ? bill.paymentHistory : [];
        const matchIdx = history.findIndex(
          (entry) => entry.expenseId && entry.expenseId.toString() === expense._id.toString(),
        );

        if (matchIdx !== -1) {
          const isMostRecent = matchIdx === history.length - 1;
          const [removed] = history.splice(matchIdx, 1);
          bill.paymentHistory = history;

          if (isMostRecent) {
            bill.isPaid = false;
            if (typeof removed.previousDueDay === 'number') {
              bill.dueDate = removed.previousDueDay;
            }
            if (removed.previousDueDate) {
              bill.nextDueDate = new Date(removed.previousDueDate);
            } else if (bill.frequency !== 'one-time') {
              bill.nextDueDate = resolveEffectiveDateForMonth(
                bill.dueDate,
                now.getUTCFullYear(),
                now.getUTCMonth(),
              );
            }
            bill.lastPaidDate =
              history.length > 0 ? history[history.length - 1].paidAt : null;
          }

          await bill.save();
        } else if (bill.frequency === 'one-time' && bill.isPaid) {
          bill.isPaid = false;
          bill.lastPaidDate = null;
          await bill.save();
        }
      }
    }

    res.status(200).json({ message: 'Expense record deleted successfully' });
  } catch (error) {
    next(error);
  }
}

