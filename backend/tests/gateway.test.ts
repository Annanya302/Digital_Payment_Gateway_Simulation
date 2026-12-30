import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import { db } from '../src/config/database.js';

describe('PaySim Multi-Bank Payment Gateway Test Suite', () => {
  beforeEach(() => {
    // Reset in-memory database to clean seed state before each test
    db.seed();
  });

  // ============================================================================
  // 1. USER ACCOUNT SYSTEM & AUTHENTICATION
  // ============================================================================
  describe('User Account System & Authentication', () => {
    it('1. should register a new customer with zero initial balance and linked bank', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'Karan Mehra',
          email: 'karan@example.com',
          mobile: '+919988776655',
          password: 'Password123!',
          pin: '4321',
          bankCode: 'HDFC',
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.user.email).toBe('karan@example.com');
      expect(res.body.data.user.role).toBe('customer');
      // Case 2: New account starts with zero balance
      expect(res.body.data.wallet.balance).toBe(0);
      // Case 3: Successful bank selection and verification
      expect(res.body.data.bankAccount).toBeDefined();
      expect(res.body.data.bankAccount.bank_code).toBe('HDFC');
      expect(res.body.data.bankAccount.verification_status).toBe('VERIFIED');
      expect(res.body.data.bankAccount.balance).toBe(0);
      expect(res.body.data.bankAccount.account_number).toContain('HDFC');
      expect(res.body.data.token).toBeDefined();
    });

    it('should reject registration with duplicate email', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'Duplicate Alex',
          email: 'aarav.mehta@example.in',
          mobile: '+919111222333',
          password: 'Password123!',
          pin: '1234',
        });

      expect(res.status).toBe(409);
      expect(res.body.success).toBe(false);
      expect(res.body.message).toMatch(/already registered/i);
    });

    it('should successfully login with valid credentials', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({
          email: 'aarav.mehta@example.in',
          password: 'Password123!',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.token).toBeDefined();
      expect(res.body.data.user.email).toBe('aarav.mehta@example.in');
      expect(res.body.data.bankAccount).toBeDefined();
      expect(res.body.data.bankAccount.bank_code).toBe('HDFC');
    });

    it('7. should reject login with invalid password', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({
          email: 'aarav.mehta@example.in',
          password: 'WrongPassword!',
        });

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });

    it('18. should block unauthorized access to protected endpoints without token', async () => {
      const res = await request(app).get('/api/wallet');
      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });
  });

  // ============================================================================
  // 2. WALLET & BANK MANAGEMENT
  // ============================================================================
  describe('Wallet & Bank Account Management', () => {
    let customerToken: string;

    beforeEach(async () => {
      const loginRes = await request(app)
        .post('/api/auth/login')
        .send({ email: 'aarav.mehta@example.in', password: 'Password123!' });
      customerToken = loginRes.body.data.token;
    });

    it('should view wallet balance and active status', async () => {
      const res = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${customerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.balance).toBe(25000);
      expect(res.body.data.status).toBe('active');
    });

    it('4. should successfully add demo money to wallet and bank account', async () => {
      // Top up wallet
      const walletRes = await request(app)
        .post('/api/wallet/topup')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ amount: 5000 });

      expect(walletRes.status).toBe(200);
      expect(walletRes.body.data.wallet.balance).toBe(30000);

      // Top up bank account
      const accountsRes = await request(app)
        .get('/api/banks/accounts')
        .set('Authorization', `Bearer ${customerToken}`);

      const primaryAcc = accountsRes.body.data[0];
      const bankTopUpRes = await request(app)
        .post(`/api/banks/accounts/${primaryAcc.account_id}/topup`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ amount: 10000 });

      expect(bankTopUpRes.status).toBe(200);
      expect(bankTopUpRes.body.data.account.balance).toBe(primaryAcc.balance + 10000);
    });

    it('should check bank balance with secure PIN verification', async () => {
      const accountsRes = await request(app)
        .get('/api/banks/accounts')
        .set('Authorization', `Bearer ${customerToken}`);

      const primaryAcc = accountsRes.body.data[0];

      // Reject incorrect PIN
      const failRes = await request(app)
        .post(`/api/banks/accounts/${primaryAcc.account_id}/check-balance`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ pin: '9999' });

      expect(failRes.status).toBe(401);
      expect(failRes.body.message).toMatch(/incorrect pin/i);

      // Accept correct PIN (1234)
      const successRes = await request(app)
        .post(`/api/banks/accounts/${primaryAcc.account_id}/check-balance`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ pin: '1234' });

      expect(successRes.status).toBe(200);
      expect(successRes.body.data.verified).toBe(true);
      expect(typeof successRes.body.data.balance).toBe('number');
    });

    it('should reject top-up with zero or negative amount', async () => {
      const res = await request(app)
        .post('/api/wallet/topup')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ amount: -500 });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });
  });

  // ============================================================================
  // 3. PAYMENT PROCESSING ENGINE & PIPELINE
  // ============================================================================
  describe('Payment Processing Pipeline & Bank Rails', () => {
    let alexToken: string;
    let priyaToken: string;

    beforeEach(async () => {
      const alexLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'aarav.mehta@example.in', password: 'Password123!' });
      alexToken = alexLogin.body.data.token;

      const priyaLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'ananya.iyer@example.in', password: 'Password123!' });
      priyaToken = priyaLogin.body.data.token;
    });

    it('5. should process a successful same-bank (Intra-Bank) transfer (Alex HDFC -> Merchant HDFC)', async () => {
      const res = await request(app)
        .post('/api/payments/merchant')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          merchantId: '20000000-0000-0000-0000-000000000001', // Amazon India (HDFC)
          amount: 1500,
          paymentMode: 'WALLET',
          pin: '1234',
          senderBankCode: 'HDFC',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.status).toBe('SUCCESS');
      expect(res.body.data.transferType).toBe('INTRA_BANK');
      expect(res.body.data.pipelineStages).toHaveLength(11);
      expect(res.body.data.pipelineStages[0].stageName).toBe('Payment Initiation');
      expect(res.body.data.pipelineStages[10].stageName).toBe('Notification Generation');
    });

    it('6. should process a successful inter-bank transfer (Alex HDFC -> Priya SBI)', async () => {
      const res = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 2500,
          paymentMode: 'WALLET',
          pin: '1234',
          senderBankCode: 'HDFC',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.status).toBe('SUCCESS');
      expect(res.body.data.transferType).toBe('INTER_BANK');
      expect(res.body.data.simulatorResponse.outcome).toBe('APPROVED');
      expect(res.body.data.pipelineStages.length).toBeGreaterThan(0);

      // Verify balance deduction
      const alexWallet = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(alexWallet.body.data.balance).toBe(22500); // 25000 - 2500
    });

    it('7. should reject payment with incorrect PIN without deducting money', async () => {
      const res = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 1000,
          paymentMode: 'WALLET',
          pin: '9999', // Incorrect PIN
        });

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);

      // Verify balance remains unchanged
      const walletRes = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(walletRes.body.data.balance).toBe(25000);
    });

    it('8. should reject payment when wallet has insufficient balance', async () => {
      const res = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 26000, // Exceeds 25000 limit and available balance
          paymentMode: 'WALLET',
          pin: '1234',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('9. should reject payment to non-existent recipient', async () => {
      const res = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ghost_user@unknown.com',
          amount: 500,
          paymentMode: 'WALLET',
          pin: '1234',
        });

      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
    });

    it('10. should safely handle gateway TIMEOUT outcome without debiting', async () => {
      const res = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 500.03, // .03 triggers TIMEOUT
          paymentMode: 'WALLET',
          pin: '1234',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.data.status).toBe('FAILED');
      expect(res.body.data.simulatorResponse.outcome).toBe('TIMEOUT');

      // Verify sender balance is completely untouched
      const walletRes = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(walletRes.body.data.balance).toBe(25000);
    });

    it('11. should handle bank server unavailable failure scenario', async () => {
      const res = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 400.04, // .04 triggers BANK_UNAVAILABLE
          paymentMode: 'WALLET',
          pin: '1234',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.data.status).toBe('FAILED');
      expect(res.body.data.failureReason).toMatch(/bank server unavailable/i);
    });

    it('12. should prevent duplicate payment processing using Idempotency-Key', async () => {
      const key = `idemp-test-${Date.now()}`;
      const payload = {
        receiverIdentifier: 'ananya.iyer@example.in',
        amount: 800,
        paymentMode: 'WALLET',
        pin: '1234',
      };

      const res1 = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .set('Idempotency-Key', key)
        .send(payload);

      expect(res1.status).toBe(200);
      const paymentId1 = res1.body.data.paymentId;

      // Duplicate submission
      const res2 = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .set('Idempotency-Key', key)
        .send(payload);

      expect(res2.status).toBe(200);
      expect(res2.body.data.paymentId).toBe(paymentId1);

      // Verify wallet was only debited once (25000 - 800 = 24200)
      const walletRes = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(walletRes.body.data.balance).toBe(24200);
    });

    it('13. should maintain failed payment balance integrity', async () => {
      const res = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 100.02, // .02 triggers DECLINED
          paymentMode: 'WALLET',
          pin: '1234',
        });

      expect(res.status).toBe(400);
      expect(res.body.data.status).toBe('FAILED');

      const walletRes = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(walletRes.body.data.balance).toBe(25000);
    });

    it('14. should successfully reverse a transaction and restore balance', async () => {
      // 1. Make payment
      const paymentRes = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 2000,
          paymentMode: 'WALLET',
          pin: '1234',
        });

      expect(paymentRes.status).toBe(200);
      const paymentId = paymentRes.body.data.paymentId;

      // 2. Perform reversal
      const reverseRes = await request(app)
        .post(`/api/payments/${paymentId}/reverse`)
        .set('Authorization', `Bearer ${alexToken}`)
        .send({ reason: 'Accidental payment' });

      expect(reverseRes.status).toBe(200);
      expect(reverseRes.body.data.status).toBe('REVERSED');
      expect(reverseRes.body.data.reversalStatus).toBe('REVERSED');

      // 3. Verify balance restored to original ₹25,000
      const walletRes = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(walletRes.body.data.balance).toBe(25000);
    });

    it('15. should put STUCK_ROLLBACK payment into PENDING escrow hold and auto-rollback in real time', async () => {
      // 1. Trigger STUCK_ROLLBACK with fast 350ms rollback timer
      const res = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 1200,
          paymentMode: 'WALLET',
          pin: '1234',
          simulatedOutcome: 'STUCK_ROLLBACK',
          rollbackDelayMs: 350,
          simulateDelayMs: 50,
        });

      expect(res.status).toBe(202);
      expect(res.body.success).toBe(true);
      expect(res.body.data.status).toBe('PENDING');
      expect(res.body.data.simulatorResponse.outcome).toBe('STUCK_ROLLBACK');
      expect(res.body.data.reversalStatus).toBe('INITIATED');
      expect(res.body.data.rollbackEtaMs).toBe(350);

      const paymentId = res.body.data.paymentId;

      // 2. While PENDING, sender wallet is debited (escrow hold) and receiver is NOT credited
      const alexDuringPending = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(alexDuringPending.body.data.balance).toBe(23800); // 25000 - 1200

      const priyaDuringPending = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${priyaToken}`);
      expect(priyaDuringPending.body.data.balance).toBe(18500); // unchanged

      // 3. Wait for automatic Saga rollback timer to fire
      await new Promise((resolve) => setTimeout(resolve, 500));

      // 4. Verify payment transitioned to REVERSED and funds were restored
      const statusRes = await request(app)
        .get(`/api/payments/${paymentId}`)
        .set('Authorization', `Bearer ${alexToken}`);

      expect(statusRes.status).toBe(200);
      expect(statusRes.body.data.status).toBe('REVERSED');
      expect(statusRes.body.data.reversalStatus).toBe('REVERSED');

      const alexAfterRollback = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(alexAfterRollback.body.data.balance).toBe(25000);
    });

    it('16. should trigger STUCK_ROLLBACK via .05 amount trigger for merchant payment and support manual reversal while pending', async () => {
      const res = await request(app)
        .post('/api/payments/merchant')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          merchantId: '20000000-0000-0000-0000-000000000002', // Swiggy Foods
          amount: 500.05, // .05 triggers STUCK_ROLLBACK
          paymentMode: 'WALLET',
          pin: '1234',
          rollbackDelayMs: 5000,
          simulateDelayMs: 50,
        });

      expect(res.status).toBe(202);
      expect(res.body.data.status).toBe('PENDING');
      const paymentId = res.body.data.paymentId;

      // Immediately trigger manual reversal while stuck in PENDING
      const revRes = await request(app)
        .post(`/api/payments/${paymentId}/reverse`)
        .set('Authorization', `Bearer ${alexToken}`)
        .send({ reason: 'User cancelled stuck payment' });

      expect(revRes.status).toBe(200);
      expect(revRes.body.data.status).toBe('REVERSED');

      const alexWallet = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(alexWallet.body.data.balance).toBe(25000);
    });
  });

  // ============================================================================
  // 4. REFUND MANAGEMENT
  // ============================================================================
  describe('Refund Management', () => {
    let alexToken: string;

    beforeEach(async () => {
      const login = await request(app)
        .post('/api/auth/login')
        .send({ email: 'aarav.mehta@example.in', password: 'Password123!' });
      alexToken = login.body.data.token;
    });

    it('should wait for merchant approval before returning a partial card refund to its source', async () => {
      const accountsRes = await request(app)
        .get('/api/banks/accounts')
        .set('Authorization', `Bearer ${alexToken}`);
      const sourceAccount = accountsRes.body.data[0];
      const startingBalance = sourceAccount.balance;

      const paymentRes = await request(app)
        .post('/api/payments/merchant')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          merchantId: '20000000-0000-0000-0000-000000000001',
          amount: 2000,
          paymentMode: 'CARD',
          pin: '1234',
          cardDetails: {
            cardNumber: '4111111111111111',
            expiry: '12/28',
            cvv: '123',
          },
        });

      expect(paymentRes.status).toBe(200);
      expect(paymentRes.body.data.status).toBe('SUCCESS');
      const paymentId = paymentRes.body.data.paymentId;

      const refundRes = await request(app)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({ paymentId, amount: 500, reason: 'Partial card refund' });

      expect(refundRes.status).toBe(201);
      expect(refundRes.body.data.refund.amount).toBe(500);
      expect(refundRes.body.data.refund.payment_mode).toBe('CARD');
      expect(refundRes.body.data.refund.status).toBe('PENDING');

      const balanceWhilePending = await request(app)
        .get('/api/banks/accounts')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(balanceWhilePending.body.data[0].balance).toBe(startingBalance - 2000);

      const merchantLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'amazon.merchant@example.com', password: 'Password123!' });
      expect(merchantLogin.status).toBe(200);
      expect(merchantLogin.body.data.user.role).toBe('merchant');
      const merchantToken = merchantLogin.body.data.token;
      const merchantWallet = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${merchantToken}`);
      expect(merchantWallet.status).toBe(403);

      const inbox = await request(app)
        .get('/api/refunds/inbox')
        .set('Authorization', `Bearer ${merchantToken}`);
      expect(inbox.status).toBe(200);
      expect(inbox.body.data).toContainEqual(
        expect.objectContaining({ refund_id: refundRes.body.data.refund.refund_id, status: 'PENDING' })
      );

      const approval = await request(app)
        .post(`/api/refunds/${refundRes.body.data.refund.refund_id}/approve`)
        .set('Authorization', `Bearer ${merchantToken}`)
        .send({});
      expect(approval.status).toBe(200);
      expect(approval.body.data.refund.status).toBe('SUCCESS');

      const duplicateApproval = await request(app)
        .post(`/api/refunds/${refundRes.body.data.refund.refund_id}/approve`)
        .set('Authorization', `Bearer ${merchantToken}`)
        .send({});
      expect(duplicateApproval.status).toBe(409);

      const balanceAfterApproval = await request(app)
        .get('/api/banks/accounts')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(balanceAfterApproval.body.data[0].balance).toBe(startingBalance - 1500);

      const merchantAccounts = await request(app)
        .get('/api/payments/merchants')
        .set('Authorization', `Bearer ${merchantToken}`);
      expect(merchantAccounts.body.data).toContainEqual(
        expect.objectContaining({ merchant_id: '20000000-0000-0000-0000-000000000001', balance: 1500 })
      );

      const refundHistory = await request(app)
        .get('/api/refunds')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(refundHistory.body.data).toContainEqual(
        expect.objectContaining({ original_payment_id: paymentId, amount: 500, payment_mode: 'CARD' })
      );

      const refundTransaction = await request(app)
        .get('/api/transactions?status=SUCCESS&type=REFUND')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(refundTransaction.body.data.transactions).toContainEqual(
        expect.objectContaining({ payment_id: paymentId, amount: 500, paymentMode: 'CARD' })
      );

      const excessRefundRes = await request(app)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({ paymentId, amount: 1501, reason: 'Check remaining refundable amount' });

      expect(excessRefundRes.status).toBe(400);
      expect(excessRefundRes.body.message).toContain('₹1500.00');
    });

    it('should let only the P2P recipient approve a refund and move funds on approval', async () => {
      const priyaLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'ananya.iyer@example.in', password: 'Password123!' });
      const rohitLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'vihaan.kapoor@example.in', password: 'Password123!' });
      const priyaToken = priyaLogin.body.data.token;
      const rohitToken = rohitLogin.body.data.token;

      const payment = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 1000,
          paymentMode: 'WALLET',
          pin: '1234',
        });
      expect(payment.status).toBe(200);

      const requestRefund = await request(app)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({ paymentId: payment.body.data.paymentId, amount: 400, reason: 'Partial transfer refund' });
      expect(requestRefund.status).toBe(201);
      expect(requestRefund.body.data.refund.status).toBe('PENDING');

      const alexWalletWhilePending = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      const priyaWalletWhilePending = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${priyaToken}`);
      expect(alexWalletWhilePending.body.data.balance).toBe(24000);
      expect(priyaWalletWhilePending.body.data.balance).toBe(19500);

      const overReservedRequest = await request(app)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({ paymentId: payment.body.data.paymentId, amount: 601, reason: 'Excess reservation' });
      expect(overReservedRequest.status).toBe(400);
      expect(overReservedRequest.body.message).toContain('₹600.00');

      const unauthorizedApproval = await request(app)
        .post(`/api/refunds/${requestRefund.body.data.refund.refund_id}/approve`)
        .set('Authorization', `Bearer ${rohitToken}`)
        .send({});
      expect(unauthorizedApproval.status).toBe(403);

      const approved = await request(app)
        .post(`/api/refunds/${requestRefund.body.data.refund.refund_id}/approve`)
        .set('Authorization', `Bearer ${priyaToken}`)
        .send({});
      expect(approved.status).toBe(200);
      expect(approved.body.data.refund.status).toBe('SUCCESS');

      const alexWallet = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${alexToken}`);
      const priyaWallet = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${priyaToken}`);
      expect(alexWallet.body.data.balance).toBe(24400);
      expect(priyaWallet.body.data.balance).toBe(19100);
    });

    it('should release a refund reservation after the recipient declines it without moving funds', async () => {
      const priyaLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'ananya.iyer@example.in', password: 'Password123!' });
      const priyaToken = priyaLogin.body.data.token;

      const payment = await request(app)
        .post('/api/payments/send')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({
          receiverIdentifier: 'ananya.iyer@example.in',
          amount: 600,
          paymentMode: 'WALLET',
          pin: '1234',
        });
      const requested = await request(app)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({ paymentId: payment.body.data.paymentId, amount: 600, reason: 'Declined refund request' });

      const declined = await request(app)
        .post(`/api/refunds/${requested.body.data.refund.refund_id}/reject`)
        .set('Authorization', `Bearer ${priyaToken}`)
        .send({ reason: 'Order completed' });
      expect(declined.status).toBe(200);
      expect(declined.body.data.refund.status).toBe('REJECTED');

      const retryRequest = await request(app)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${alexToken}`)
        .send({ paymentId: payment.body.data.paymentId, amount: 600, reason: 'Retry after decline' });
      expect(retryRequest.status).toBe(201);
      expect(retryRequest.body.data.refund.status).toBe('PENDING');

      const refundTransactions = await request(app)
        .get('/api/transactions?status=SUCCESS&type=REFUND')
        .set('Authorization', `Bearer ${alexToken}`);
      expect(refundTransactions.body.data.transactions).toHaveLength(0);
    });
  });

  // ============================================================================
  // 5. ADMIN ACCESS RESTRICTIONS & REAL-TIME ANALYTICS
  // ============================================================================
  describe('Admin Access Restrictions & Analytics', () => {
    let adminToken: string;
    let customerToken: string;

    beforeEach(async () => {
      const adminLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'admin@paymentgateway.com', password: 'AdminPass123!' });
      adminToken = adminLogin.body.data.token;

      const customerLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'aarav.mehta@example.in', password: 'Password123!' });
      customerToken = customerLogin.body.data.token;
    });

    it('17. should ensure Admin has NO personal wallet and cannot access wallet endpoints', async () => {
      const res = await request(app)
        .get('/api/wallet')
        .set('Authorization', `Bearer ${adminToken}`);

      // Admin has no wallet, returns 404
      expect(res.status).toBe(404);
      expect(res.body.message).toMatch(/wallet not found/i);
    });

    it('18. should block standard customer from accessing admin dashboard APIs', async () => {
      const res = await request(app)
        .get('/api/admin/dashboard')
        .set('Authorization', `Bearer ${customerToken}`);

      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
      expect(res.body.message).toMatch(/administrator (privileges|role) required/i);
    });

    it('16. should calculate real bank-wise statistics, hourly activity and metrics for Admin', async () => {
      const res = await request(app)
        .get('/api/admin/dashboard')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      const { metrics, bankStats, hourlyActivity, dailyVolume, userRegistrationTrends } = res.body.data;
      expect(metrics.totalUsers).toBeGreaterThanOrEqual(4);
      expect(metrics.totalBankAccounts).toBeGreaterThanOrEqual(3);
      expect(bankStats).toHaveLength(5); // SBI, HDFC, ICICI, AXIS, PNB
      expect(bankStats[0]).toHaveProperty('code');
      expect(bankStats[0]).toHaveProperty('healthStatus');
      expect(hourlyActivity).toHaveLength(24);
      expect(dailyVolume).toHaveLength(7);
      expect(userRegistrationTrends).toHaveLength(7);
    });

    it('should view system audit logs via Admin API', async () => {
      const res = await request(app)
        .get('/api/admin/audit-logs')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.logs).toBeDefined();
    });
  });
});
