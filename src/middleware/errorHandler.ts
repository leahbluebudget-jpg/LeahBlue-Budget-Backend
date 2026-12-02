import { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({ message: 'Route not found' });
}

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err.message && err.message.includes('not allowed by CORS')) {
    res.status(403).json({ message: 'Origin not allowed by CORS' });
    return;
  }

  if (env.nodeEnv === 'production') {
    console.error('Unhandled server error:', err.name, '-', err.message);
    res.status(500).json({ message: 'Internal server error' });
    return;
  }

  console.error(err);
  res.status(500).json({
    message: err.message || 'Internal server error',
  });
}

