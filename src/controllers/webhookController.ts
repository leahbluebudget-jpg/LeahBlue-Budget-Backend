import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { Resend } from 'resend';
import { getEmailFrom, getPrimaryFrontendUrl } from '../config/env';
import { AccessKey } from '../models/AccessKey';
import { User } from '../models/User';

function verifyWebhookSecret(req: Request): boolean {
  const expectedSecret = process.env.STAN_WEBHOOK_SECRET;
  if (!expectedSecret) {
    return false;
  }

  const headerSecret = req.headers['x-webhook-secret'];
  const authHeader = req.headers.authorization;
  const candidate =
    typeof headerSecret === 'string' && headerSecret.trim()
      ? headerSecret.trim()
      : typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : '';

  if (!candidate) {
    return false;
  }

  const expectedBuf = Buffer.from(expectedSecret, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, candidateBuf);
}

function extractCustomerEmail(body: Record<string, unknown>): string {
  const rawEmail =
    body.email || body.customer_email || body['Customer Email'] || body.buyer_email || '';
  return typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
}

/**
 * Handles incoming webhooks from Stan Store upon purchase.
 * - For existing / previously refunded users: ensures `hasPaidAccess = true` and emails a direct login/reset link.
 * - For new buyers: generates a unique, single-use activation token, stores it in MongoDB,
 *   and emails their personalized activation link via Resend.
 * Returns HTTP 502 and deletes any newly created unsent AccessKey if email delivery fails so
 * upstream automation (e.g., Google Apps Script / Zapier) can retry cleanly.
 */
export async function handleStanStoreWebhook(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!verifyWebhookSecret(req)) {
      res.status(401).json({ message: 'Unauthorized: Invalid or missing webhook secret' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const email = extractCustomerEmail(body);
    const rawName = body.name || body.customer_name || body['Customer Name'] || body.first_name || '';

    if (!email) {
      res.status(400).json({ message: 'Customer email is required in webhook payload' });
      return;
    }

    const resendApiKey = process.env.RESEND_API_KEY;
    if (!resendApiKey) {
      console.error('Stan Store webhook failed: RESEND_API_KEY is not configured');
      res.status(502).json({ message: 'Email delivery service is not configured' });
      return;
    }

    const customerName = typeof rawName === 'string' ? rawName.trim() : '';
    const frontendUrl = getPrimaryFrontendUrl();
    const resend = new Resend(resendApiKey);
    const fromEmail = getEmailFrom();

    // Handle existing / previously refunded user re-purchasing
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      const wasRevoked = !existingUser.hasPaidAccess;
      if (wasRevoked) {
        existingUser.hasPaidAccess = true;
        await existingUser.save();
      }

      const loginLink = `${frontendUrl}/login`;
      const forgotPasswordLink = `${frontendUrl}/forgot-password`;

      try {
        const { error: emailError } = await resend.emails.send({
          from: fromEmail,
          to: email,
          subject: 'Your MoneyFlow 360 Access Is Active',
          html: `
            <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #2F2D29; background-color: #FAF6EE; border-radius: 12px; border: 1px solid #E2D8C8;">
              <span style="display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #587D9F; background-color: #E8F0F7; padding: 4px 10px; border-radius: 999px; margin-bottom: 12px;">MoneyFlow 360</span>
              <h1 style="color: #2F2D29; font-size: 24px; font-weight: 700; margin: 0 0 12px;">Welcome back to MoneyFlow 360${customerName ? `, ${customerName}` : ''}!</h1>
              <p style="font-size: 15px; line-height: 1.5; color: #5E5950; margin: 0 0 16px;">
                Thank you for your Stan Store purchase. Your MoneyFlow 360 account is active and ready to use.
              </p>
              <div style="text-align: center; margin: 28px 0;">
                <a href="${loginLink}" style="display: inline-block; background-color: #6C92B5; color: #FFFDF8; font-size: 15px; font-weight: 600; text-decoration: none; padding: 13px 28px; border-radius: 8px;">
                  Log In to MoneyFlow 360 →
                </a>
              </div>
              <p style="font-size: 13px; line-height: 1.5; color: #5E5950; margin: 16px 0 0;">
                Forgot your password? You can set a new one anytime here:<br />
                <a href="${forgotPasswordLink}" style="color: #587D9F;">${forgotPasswordLink}</a>
              </p>
              <hr style="border: none; border-top: 1px solid #E2D8C8; margin: 24px 0 16px;" />
              <p style="font-size: 12px; color: #847E73; margin: 0;">
                MoneyFlow 360 By Leah Blue • Every paycheck accounted for. Every dollar with a purpose.
              </p>
            </div>
          `,
        });

        if (emailError) {
          console.error(
            'Resend active-access email delivery error:',
            emailError.name,
            '-',
            emailError.message,
          );
          res.status(502).json({ message: 'Failed to deliver access confirmation email' });
          return;
        }
      } catch (emailErr) {
        console.error('Error sending active-access email via Resend:', emailErr);
        res.status(502).json({ message: 'Failed to deliver access confirmation email' });
        return;
      }

      res.status(200).json({
        success: true,
        message: 'Existing user access confirmed and email sent',
        email,
        reactivated: wasRevoked,
      });
      return;
    }

    // New customer: generate secure 32-byte hex activation token (30-day expiration)
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const accessKey = await AccessKey.create({
      token,
      email,
      customerName: customerName || undefined,
      expiresAt,
      source: 'stan-store',
    });

    const activationLink = `${frontendUrl}/register?token=${token}&email=${encodeURIComponent(email)}`;

    const cleanupUnsentKey = async () => {
      await AccessKey.deleteOne({ _id: accessKey._id }).catch((cleanupErr) => {
        console.error('Failed to delete unsent AccessKey after email error:', cleanupErr);
      });
    };

    try {
      const { error: emailError } = await resend.emails.send({
        from: fromEmail,
        to: email,
        subject: 'Welcome to MoneyFlow 360 — Activate Your Account',
        html: `
          <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #2F2D29; background-color: #FAF6EE; border-radius: 12px; border: 1px solid #E2D8C8;">
            <span style="display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #587D9F; background-color: #E8F0F7; padding: 4px 10px; border-radius: 999px; margin-bottom: 12px;">MoneyFlow 360</span>
            <h1 style="color: #2F2D29; font-size: 24px; font-weight: 700; margin: 0 0 12px;">Welcome to MoneyFlow 360${customerName ? `, ${customerName}` : ''}!</h1>
            <p style="font-size: 15px; line-height: 1.5; color: #5E5950; margin: 0 0 16px;">
              Thank you for your Stan Store purchase. Your budget planner is ready to unlock.
            </p>
            <p style="font-size: 15px; line-height: 1.5; color: #5E5950; margin: 0 0 24px;">
              Click the button below to create your password and activate your account:
            </p>
            <div style="text-align: center; margin: 28px 0;">
              <a href="${activationLink}" style="display: inline-block; background-color: #6C92B5; color: #FFFDF8; font-size: 15px; font-weight: 600; text-decoration: none; padding: 13px 28px; border-radius: 8px;">
                Activate My Account →
              </a>
            </div>
            <p style="font-size: 13px; line-height: 1.4; color: #847E73; margin: 24px 0 0;">
              Or copy and paste this link into your browser:<br />
              <a href="${activationLink}" style="color: #587D9F; word-break: break-all;">${activationLink}</a>
            </p>
            <hr style="border: none; border-top: 1px solid #E2D8C8; margin: 24px 0 16px;" />
            <p style="font-size: 12px; color: #847E73; margin: 0;">
              MoneyFlow 360 By Leah Blue • Every paycheck accounted for. Every dollar with a purpose.
            </p>
          </div>
        `,
      });

      if (emailError) {
        console.error(
          'Resend Stan Store activation email error:',
          emailError.name,
          '-',
          emailError.message,
        );
        await cleanupUnsentKey();
        res.status(502).json({ message: 'Failed to deliver activation email' });
        return;
      }
    } catch (emailErr) {
      console.error('Error sending Stan Store activation email via Resend:', emailErr);
      await cleanupUnsentKey();
      res.status(502).json({ message: 'Failed to deliver activation email' });
      return;
    }

    res.status(201).json({
      success: true,
      message: 'Activation link generated and sent to customer',
      token: accessKey.token,
      email: accessKey.email,
      activationLink,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Handles refund / access revocation webhooks from Stan Store (via Zapier).
 * Immediately revokes the user's paid access (invalidating active JWTs on the next request)
 * and marks any unused activation tokens for that email as used.
 */
export async function handleStanStoreRevoke(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!verifyWebhookSecret(req)) {
      res.status(401).json({ message: 'Unauthorized: Invalid or missing webhook secret' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const email = extractCustomerEmail(body);

    if (!email) {
      res.status(400).json({ message: 'Customer email is required in webhook payload' });
      return;
    }

    const now = new Date();
    const [updatedUser, tokenResult] = await Promise.all([
      User.findOneAndUpdate(
        { email },
        {
          $set: {
            hasPaidAccess: false,
            resetPasswordToken: null,
            resetPasswordExpires: null,
          },
        },
        { new: true },
      ),
      AccessKey.updateMany(
        { email, isUsed: false },
        { $set: { isUsed: true, usedAt: now } },
      ),
    ]);

    res.status(200).json({
      success: true,
      message: 'Customer access revoked',
      email,
      userRevoked: Boolean(updatedUser),
      invalidatedTokens: tokenResult.modifiedCount ?? 0,
    });
  } catch (error) {
    next(error);
  }
}
