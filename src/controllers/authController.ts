import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { NextFunction, Request, Response } from 'express';
import jwt, { SignOptions } from 'jsonwebtoken';
import { Resend } from 'resend';
import { env, getEmailFrom, getPrimaryFrontendUrl } from '../config/env';
import { AccessKey } from '../models/AccessKey';
import { IUser, User } from '../models/User';

const SALT_ROUNDS = 10;
const MIN_PASSWORD_LENGTH = 15;
const MAX_PASSWORD_BYTES = 72;

function validateNewPassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long. Tip: a 3-4 word passphrase is easy to remember and secure.`;
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    return `Password is too long (maximum ${MAX_PASSWORD_BYTES} UTF-8 bytes). Please shorten your passphrase slightly.`;
  }
  return null;
}

function hashResetToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function signAuthToken(user: IUser): string {
  if (!env.jwtSecret) {
    throw new Error('JWT_SECRET is not configured');
  }

  const options: SignOptions = {
    expiresIn: env.jwtExpiresIn as SignOptions['expiresIn'],
  };

  return jwt.sign(
    {
      userId: user._id.toString(),
      email: user.email,
      hasPaidAccess: user.hasPaidAccess,
    },
    env.jwtSecret,
    options,
  );
}

function serializeUser(user: IUser) {
  return {
    id: user._id.toString(),
    email: user.email,
    hasPaidAccess: user.hasPaidAccess,
  };
}

/**
 * Registers a new user after verifying a unique, single-use Stan Store activation token.
 */
export async function register(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { email, password, accessKey, token } = req.body ?? {};

    if (typeof email !== 'string' || typeof password !== 'string') {
      res.status(400).json({ message: 'Email and password are required' });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !password) {
      res.status(400).json({ message: 'Email and password are required' });
      return;
    }

    const passwordError = validateNewPassword(password);
    if (passwordError) {
      res.status(400).json({ message: passwordError });
      return;
    }

    const candidateToken =
      typeof token === 'string' && token.trim()
        ? token.trim()
        : typeof accessKey === 'string' && accessKey.trim()
          ? accessKey.trim()
          : '';

    if (!candidateToken) {
      res.status(403).json({
        message: 'Activation link or token is required to register. Access is only available with a valid Stan Store purchase.',
      });
      return;
    }

    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      res.status(409).json({ message: 'An account with this email already exists' });
      return;
    }

    const now = new Date();
    // Atomically claim the single-use activation token to prevent race conditions
    const claimedKey = await AccessKey.findOneAndUpdate(
      {
        token: candidateToken,
        isUsed: false,
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      },
      { $set: { isUsed: true, usedAt: now } },
      { new: true },
    );

    if (!claimedKey) {
      const existingKey = await AccessKey.findOne({ token: candidateToken });
      if (existingKey && !existingKey.isUsed && existingKey.expiresAt && existingKey.expiresAt.getTime() <= now.getTime()) {
        res.status(403).json({
          message: 'This activation link has expired. Please contact support.',
        });
        return;
      }
      res.status(403).json({
        message: 'This activation link is invalid or has already been used. Please verify your purchase.',
      });
      return;
    }

    const rollbackToken = async () => {
      await AccessKey.updateOne(
        { _id: claimedKey._id },
        { $set: { isUsed: false, usedAt: null } },
      ).catch((rollbackErr) => {
        console.error('Failed to rollback activation token:', rollbackErr);
      });
    };

    if (claimedKey.email && claimedKey.email.toLowerCase() !== normalizedEmail) {
      await rollbackToken();
      res.status(400).json({
        message: `This activation link is assigned to a different email address (${claimedKey.email}). Please register using that email or contact support.`,
      });
      return;
    }

    let user: IUser;
    try {
      const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);
      user = await User.create({
        email: normalizedEmail,
        password: hashedPassword,
        hasPaidAccess: true,
      });
    } catch (createErr) {
      await rollbackToken();
      const mongoCode = (createErr as { code?: number })?.code;
      if (mongoCode === 11000) {
        res.status(409).json({ message: 'An account with this email already exists' });
        return;
      }
      throw createErr;
    }

    const authToken = signAuthToken(user);

    res.status(201).json({
      message: 'User registered successfully',
      token: authToken,
      user: serializeUser(user),
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Validates an activation token on page load to pre-verify purchase and prefill email.
 */
export async function verifyActivationToken(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const rawToken = req.params.token;
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token) {
      res.status(400).json({ valid: false, message: 'Token is required' });
      return;
    }

    const keyDoc = await AccessKey.findOne({ token });
    if (!keyDoc) {
      res.status(404).json({ valid: false, message: 'This activation link is invalid.' });
      return;
    }

    if (keyDoc.isUsed) {
      res.status(400).json({
        valid: false,
        message: 'This activation link has already been used. Please sign in to your existing account.',
      });
      return;
    }

    if (keyDoc.expiresAt && keyDoc.expiresAt.getTime() < Date.now()) {
      res.status(400).json({
        valid: false,
        message: 'This activation link has expired. Please contact support.',
      });
      return;
    }

    res.status(200).json({
      valid: true,
      email: keyDoc.email,
      customerName: keyDoc.customerName,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Authenticates an existing user by email and password and returns a JWT token.
 */
export async function login(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { email, password } = req.body ?? {};

    if (typeof email !== 'string' || typeof password !== 'string') {
      res.status(400).json({ message: 'Email and password are required' });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !password) {
      res.status(400).json({ message: 'Email and password are required' });
      return;
    }

    const user = await User.findOne({ email: normalizedEmail });
    if (!user) {
      res.status(401).json({ message: 'Invalid email or password' });
      return;
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      res.status(401).json({ message: 'Invalid email or password' });
      return;
    }

    if (!user.hasPaidAccess) {
      res.status(403).json({
        message: 'Your access to MoneyFlow 360 has been revoked. Please contact support.',
      });
      return;
    }

    const token = signAuthToken(user);

    res.status(200).json({
      message: 'Login successful',
      token,
      user: serializeUser(user),
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Sends a password reset email via Resend if the user account exists.
 */
export async function forgotPassword(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { email } = req.body ?? {};

    if (typeof email !== 'string') {
      res.status(400).json({ message: 'Email is required' });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      res.status(400).json({ message: 'Email is required' });
      return;
    }

    const user = await User.findOne({ email: normalizedEmail });
    if (!user || !user.hasPaidAccess) {
      res.status(200).json({
        message: 'If an account exists, a reset link has been sent to your email.',
      });
      return;
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = hashResetToken(rawToken);
    const expires = new Date(Date.now() + 3600000); // 1 hour

    user.resetPasswordToken = hashedToken;
    user.resetPasswordExpires = expires;
    await user.save();

    const resendApiKey = process.env.RESEND_API_KEY || env.resendApiKey;
    if (!resendApiKey) {
      console.error('RESEND_API_KEY is not configured');
      res.status(500).json({ message: 'Email service is not configured' });
      return;
    }

    const resend = new Resend(resendApiKey);
    const frontendBase = getPrimaryFrontendUrl();
    const resetUrl = `${frontendBase}/reset-password/${rawToken}`;
    const fromAddress = getEmailFrom();

    const { error: resendError } = await resend.emails.send({
      from: fromAddress,
      to: user.email,
      subject: 'Reset Your MoneyFlow 360 Password',
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; background-color: #fcfbf9; border: 1px solid #e6e2da; border-radius: 12px; color: #22201d;">
          <h2 style="color: #22201d; margin-top: 0;">Reset Your Password</h2>
          <p style="color: #5a564f; font-size: 15px; line-height: 1.5;">
            You requested to reset your password for your <strong>MoneyFlow 360</strong> account. Click the button below to set a new password:
          </p>
          <p style="text-align: center; margin: 28px 0;">
            <a href="${resetUrl}" style="display: inline-block; background-color: #4a7b9d; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 15px;">Reset Password</a>
          </p>
          <p style="color: #5a564f; font-size: 13px; line-height: 1.4;">
            This link is valid for 1 hour. If you did not make this request, you can safely ignore this email.
          </p>
          <hr style="border: none; border-top: 1px solid #e6e2da; margin: 24px 0;" />
          <p style="color: #8c887f; font-size: 12px; word-break: break-all;">
            If the button doesn't work, copy and paste this URL into your browser:<br />
            <a href="${resetUrl}" style="color: #4a7b9d;">${resetUrl}</a>
          </p>
        </div>
      `,
    });

    if (resendError) {
      console.error(
        'Resend forgot-password delivery error:',
        resendError.name,
        '-',
        resendError.message,
      );
      res.status(502).json({
        message: 'Unable to send password reset email right now. Please try again shortly.',
      });
      return;
    }

    res.status(200).json({
      message: 'If an account exists, a reset link has been sent to your email.',
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Validates a password reset token on page load before showing the reset form.
 */
export async function verifyResetToken(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const rawTokenParam = req.params.token;
    const rawToken = typeof rawTokenParam === 'string' ? rawTokenParam.trim() : '';

    if (!rawToken) {
      res.status(400).json({
        valid: false,
        message: 'This password reset link is invalid or has expired. Please request a new reset link.',
      });
      return;
    }

    const hashedToken = hashResetToken(rawToken);
    const user = await User.findOne({
      resetPasswordToken: { $in: [hashedToken, rawToken] },
      resetPasswordExpires: { $gt: new Date() },
      hasPaidAccess: true,
    });

    if (!user) {
      res.status(400).json({
        valid: false,
        message: 'This password reset link is invalid, expired, or has already been used. Please request a new reset link.',
      });
      return;
    }

    res.status(200).json({ valid: true });
  } catch (error) {
    next(error);
  }
}

/**
 * Resets the user's password using the token sent via email.
 */
export async function resetPassword(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const rawTokenParam = req.params.token;
    const rawToken = typeof rawTokenParam === 'string' ? rawTokenParam.trim() : '';
    const { password } = req.body ?? {};

    if (!rawToken || typeof password !== 'string') {
      res.status(400).json({ message: 'Token and new password are required' });
      return;
    }

    const passwordError = validateNewPassword(password);
    if (passwordError) {
      res.status(400).json({ message: passwordError });
      return;
    }

    const hashedToken = hashResetToken(rawToken);
    const user = await User.findOne({
      resetPasswordToken: { $in: [hashedToken, rawToken] },
      resetPasswordExpires: { $gt: new Date() },
      hasPaidAccess: true,
    });

    if (!user) {
      res.status(400).json({
        message: 'This password reset link is invalid, expired, or has already been used. Please request a new reset link.',
      });
      return;
    }

    const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);
    user.password = hashedPassword;
    user.resetPasswordToken = null;
    user.resetPasswordExpires = null;
    await user.save();

    res.status(200).json({
      message: 'Password reset successfully. Please sign in with your email and new password.',
    });
  } catch (error) {
    next(error);
  }
}

