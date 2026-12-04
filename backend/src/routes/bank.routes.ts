import { Router } from 'express';
import { bankController } from '../controllers/bank.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { requireAdmin, requireCustomerOrAdmin } from '../middleware/role.middleware.js';

const router = Router();

// Public: list available simulated banks
router.get('/', bankController.getBanks);

// Authenticated customer endpoints
router.get('/accounts', authenticate, requireCustomerOrAdmin, bankController.getUserAccounts);
router.post('/accounts', authenticate, requireCustomerOrAdmin, bankController.linkAccount);
router.patch('/accounts/:id/primary', authenticate, requireCustomerOrAdmin, bankController.setPrimary);
router.post('/accounts/:id/topup', authenticate, requireCustomerOrAdmin, bankController.topUpAccount);
router.post('/accounts/:id/check-balance', authenticate, requireCustomerOrAdmin, bankController.checkBalance.bind(bankController));

// Admin-only: Toggle bank switch health status
router.patch('/:code/health', authenticate, requireAdmin, bankController.updateHealth);

export default router;
