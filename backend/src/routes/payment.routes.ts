import { Router } from 'express';
import { paymentController } from '../controllers/payment.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { validateBody } from '../middleware/validate.middleware.js';
import { sendMoneySchema, payMerchantSchema } from '../validators/payment.validator.js';
import { requireCustomerOrAdmin } from '../middleware/role.middleware.js';

const router = Router();

router.use(authenticate);

router.post('/send', requireCustomerOrAdmin, validateBody(sendMoneySchema), paymentController.sendMoney);
router.post('/merchant', requireCustomerOrAdmin, validateBody(payMerchantSchema), paymentController.payMerchant);
router.post('/:id/reverse', paymentController.reversePayment);
router.post('/:id/reconcile', paymentController.reconcilePayment);
router.get('/merchants', paymentController.getMerchants);
router.get('/:id', paymentController.getPaymentDetails);

export default router;
