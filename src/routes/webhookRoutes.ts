import { Router } from 'express';
import {
  handleStanStoreRevoke,
  handleStanStoreWebhook,
} from '../controllers/webhookController';

const router = Router();

// Stan Store Webhook endpoints (triggered via Zapier upon purchase or refund)
router.post('/stan-store', handleStanStoreWebhook);
router.post('/stan-store/revoke', handleStanStoreRevoke);

export default router;
