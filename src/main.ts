import cors, { CorsOptions } from 'cors';
import express from 'express';
import helmet from 'helmet';
import { connectDB } from './config/db';
import { env, getAllowedOrigins, getPrimaryFrontendUrl, normalizeOrigin } from './config/env';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import routes from './routes';

const app = express();

// Trust Render's reverse proxy so express-rate-limit reads real client IPs accurately
app.set('trust proxy', 1);

const allowedOrigins = getAllowedOrigins();
const allowedOriginSet = new Set(allowedOrigins);

const corsOptions: CorsOptions = {
  origin: (origin, callback) => {
    if (!origin) {
      callback(null, true);
      return;
    }

    const normalized = normalizeOrigin(origin);
    if (allowedOriginSet.has(normalized)) {
      callback(null, true);
      return;
    }

    console.warn(`CORS blocked origin: ${origin}`);
    callback(new Error(`Origin ${origin} not allowed by CORS`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Webhook-Secret'],
  optionsSuccessStatus: 204,
};

app.use(helmet());
app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));
app.use(express.json());

app.get('/', (_req, res) => {
  res.status(200).json({ status: 'LeahBlue Budget API is running' });
});

app.use('/api', routes);

app.use(notFoundHandler);
app.use(errorHandler);

const PORT = Number(process.env.PORT) || 5000;

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
});

async function bootstrap(): Promise<void> {
  app.listen(PORT, () => {
    console.log(`Server running in ${env.nodeEnv} mode on port ${PORT}`);
    console.log(`Primary frontend URL: ${getPrimaryFrontendUrl()}`);
    console.log(`CORS allowed origins: ${allowedOrigins.join(', ')}`);
  });

  await connectDB();
}

bootstrap();
