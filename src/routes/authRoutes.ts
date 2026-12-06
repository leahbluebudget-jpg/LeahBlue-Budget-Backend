import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  forgotPassword,
  login,
  register,
  resetPassword,
  verifyActivationToken,
  verifyResetToken,
} from '../controllers/authController';

const router = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many requests. Please wait a few minutes and try again.' },
});

const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    message: 'Too many password reset requests. Please wait 15 minutes before trying again.',
  },
});

router.post('/register', authLimiter, register);
router.get('/verify-token/:token', authLimiter, verifyActivationToken);
router.post('/login', authLimiter, login);
router.post('/forgot-password', forgotPasswordLimiter, forgotPassword);
router.get('/verify-reset-token/:token', authLimiter, verifyResetToken);
router.post('/reset-password/:token', authLimiter, resetPassword);

export default router;

