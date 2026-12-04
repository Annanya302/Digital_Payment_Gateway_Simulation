import { Router } from 'express';
import { refundController } from '../controllers/refund.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { validateBody } from '../middleware/validate.middleware.js';
import { refundDecisionSchema, requestRefundSchema } from '../validators/refund.validator.js';
import { requireCustomer } from '../middleware/role.middleware.js';

const router = Router();

router.use(authenticate);

router.post('/', requireCustomer, validateBody(requestRefundSchema), refundController.requestRefund);
router.get('/', refundController.getRefunds);
router.get('/inbox', refundController.getRefundInbox);
router.post('/:id/approve', validateBody(refundDecisionSchema), refundController.approveRefund);
router.post('/:id/reject', validateBody(refundDecisionSchema), refundController.rejectRefund);
router.get('/:id', refundController.getRefundById);

export default router;
