import { Router } from 'express';
import {
  createPaycheckPlan,
  deletePaycheckPlan,
  getPaycheckPlanById,
  getPaycheckPlans,
  getPaycheckPlanSuggestion,
  updatePaycheckPlan,
} from '../controllers/paycheckPlanController';
import { authMiddleware } from '../middleware/authMiddleware';

const router = Router();

router.use(authMiddleware);

router.get('/suggest', getPaycheckPlanSuggestion);
router.route('/').get(getPaycheckPlans).post(createPaycheckPlan);
router
  .route('/:id')
  .get(getPaycheckPlanById)
  .put(updatePaycheckPlan)
  .patch(updatePaycheckPlan)
  .delete(deletePaycheckPlan);

export default router;
