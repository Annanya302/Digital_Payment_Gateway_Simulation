import { v4 as uuidv4 } from 'uuid';
import { db, supabase } from '../config/database.js';
import { config } from '../config/env.js';
import {
  Payment,
  Transaction,
  Wallet,
  PaymentMode,
  SimulatorOutcome,
  PipelineStage,
  BankCode,
  UserRole,
  BankAccount,
} from '../types/models.js';
import { bankSimulator, SimulatorResponse } from '../simulators/bankSimulator.js';
import { comparePin } from '../utils/password.js';
import { generateReferenceId } from '../utils/idGenerator.js';
import { notificationService } from './notification.service.js';
import { socketService } from './socket.service.js';
import { auditService } from './audit.service.js';
import { logger } from '../utils/logger.js';

export interface SendMoneyParams {
  senderId: string;
  receiverIdentifier: string;
  amount: number;
  paymentMode: PaymentMode;
  pin: string;
  senderBankCode?: BankCode;
  idempotencyKey?: string;
  simulatedOutcome?: SimulatorOutcome;
  rollbackDelayMs?: number;
  simulateDelayMs?: number;
  chaosMode?: boolean;
  cardDetails?: {
    cardNumber?: string;
    expiry?: string;
    cvv?: string;
  };
}

export interface PayMerchantParams {
  senderId: string;
  merchantId: string;
  amount: number;
  paymentMode: PaymentMode;
  pin: string;
  senderBankCode?: BankCode;
  idempotencyKey?: string;
  simulatedOutcome?: SimulatorOutcome;
  rollbackDelayMs?: number;
  simulateDelayMs?: number;
  chaosMode?: boolean;
  cardDetails?: {
    cardNumber?: string;
    expiry?: string;
    cvv?: string;
  };
}

export interface PaymentReceipt {
  paymentId: string;
  referenceId: string;
  amount: number;
  paymentMode: PaymentMode;
  status: 'SUCCESS' | 'FAILED' | 'PENDING' | 'REVERSED';
  sender: {
    userId: string;
    name: string;
    email: string;
    bankCode?: string;
    accountNumber?: string;
  };
  receiver?: {
    userId: string;
    name: string;
    email: string;
    bankCode?: string;
    accountNumber?: string;
  } | null;
  merchant?: {
    merchantId: string;
    name: string;
    upiId: string;
    bankCode?: string;
  } | null;
  transferType?: 'INTRA_BANK' | 'INTER_BANK';
  simulatorResponse: SimulatorResponse;
  pipelineStages: PipelineStage[];
  failureReason?: string | null;
  reversalStatus?: 'NONE' | 'INITIATED' | 'REVERSED';
  reversalReason?: string | null;
  rollbackEtaMs?: number | null;
  rollbackAt?: string | null;
  createdAt: string;
}

export class PaymentService {
  private requirePersistedPaymentMode(paymentMode: PaymentMode): void {
    void paymentMode;
  }

  private async getWalletForSettlement(userId: string): Promise<Wallet | undefined> {
    if (config.nodeEnv === 'test') return db.getWalletByUserId(userId);
    if (!supabase) {
      throw { statusCode: 503, message: 'Supabase service database is unavailable' };
    }

    const { data, error } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) {
      throw { statusCode: 503, message: `Could not read wallet from Supabase: ${error.message}` };
    }
    if (!data) return undefined;
    return { ...data, balance: Number(data.balance) } as Wallet;
  }

  private async findPersistedPaymentByIdempotencyKey(key: string): Promise<Payment | undefined> {
    if (config.nodeEnv === 'test') return undefined;
    if (!supabase) {
      throw { statusCode: 503, message: 'Supabase service database is unavailable' };
    }

    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .eq('idempotency_key', key)
      .maybeSingle();
    if (error) {
      throw { statusCode: 503, message: `Could not read payment from Supabase: ${error.message}` };
    }
    if (!data) return undefined;
    return db.createPayment({ ...data, amount: Number(data.amount) } as Payment);
  }

  private pendingRollbackTimers: Map<string, { midTimer?: NodeJS.Timeout; rollbackTimer: NodeJS.Timeout }> = new Map();

  private clearRollbackTimers(paymentId: string) {
    const timers = this.pendingRollbackTimers.get(paymentId);
    if (timers) {
      if (timers.midTimer) clearTimeout(timers.midTimer);
      clearTimeout(timers.rollbackTimer);
      this.pendingRollbackTimers.delete(paymentId);
    }
  }

    private async persistCompletePayment(params: {
      paymentId: string;
      senderId: string;
      receiverId?: string;
      merchantId?: string;
      amount: number;
      paymentMode: PaymentMode;
      sourceType: 'WALLET'|'BANK_ACCOUNT'|'CARD';
      sourceId: string;
      referenceId: string;
      idempotencyKey?: string;
      pipelineStages: PipelineStage[];
    }): Promise<Payment | null> {
      if (config.nodeEnv === 'test') return null;
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const rpcMode = params.paymentMode === 'CARD'
        ? 'CREDIT_CARD'
        : params.paymentMode === 'DEBIT_CARD'
          ? 'DEBIT_CARD'
          : params.paymentMode === 'UPI'
            ? 'UPI'
            : params.paymentMode === 'NET_BANKING'
              ? 'NET_BANKING'
              : 'WALLET';
      const authorizationReference = `AUTH-${params.referenceId}`;
      const { data, error } = await supabase.rpc('process_complete_payment', {
        p_payment_id: params.paymentId,
        p_sender_id: params.senderId,
        p_receiver_id: params.receiverId ?? null,
        p_merchant_id: params.merchantId ?? null,
        p_amount: params.amount,
        p_payment_mode: rpcMode,
        p_source_type: rpcMode === 'CREDIT_CARD' || rpcMode === 'DEBIT_CARD'
          ? 'CARD'
          : rpcMode === 'WALLET'
            ? 'WALLET'
            : 'BANK_ACCOUNT',
        p_source_id: params.sourceId,
        p_reference_id: params.referenceId,
        p_idempotency_key: params.idempotencyKey ?? null,
        p_authorization_reference: authorizationReference,
        p_authorization_response: { approved: true, authorizationReference },
        p_pipeline_stages: params.pipelineStages,
      });
      if (error) throw { statusCode: 503, message: `Persistent payment settlement failed: ${error.message}` };
      const result = data as { payment?: Payment } | null;
      if (!result?.payment) throw { statusCode: 503, message: 'Supabase returned an invalid payment result' };
      return result.payment;
    }

  private debitSenderSource(senderId: string, paymentMode: PaymentMode, amount: number) {
    if (paymentMode === 'WALLET') {
      db.updateWalletBalance(senderId, -amount);
      return;
    }
    const primaryAcc = db.getPrimaryBankAccount(senderId);
    if (primaryAcc) {
      db.updateBankAccountBalance(primaryAcc.account_id, -amount);
    } else if (db.getWalletByUserId(senderId)) {
      db.updateWalletBalance(senderId, -amount);
    }
  }

  private creditSenderSource(senderId: string, paymentMode: PaymentMode, amount: number) {
    if (paymentMode === 'WALLET') {
      db.updateWalletBalance(senderId, amount);
      return;
    }
    const primaryAcc = db.getPrimaryBankAccount(senderId);
    if (primaryAcc) {
      db.updateBankAccountBalance(primaryAcc.account_id, amount);
    } else if (db.getWalletByUserId(senderId)) {
      db.updateWalletBalance(senderId, amount);
    }
  }

  private async persistWalletMerchantPayment(params: {
    paymentId: string;
    senderId: string;
    merchantId: string;
    amount: number;
    referenceId: string;
    idempotencyKey?: string;
    senderBankCode: string;
    receiverBankCode: string;
    transferType: 'INTRA_BANK' | 'INTER_BANK';
    pipelineStages: PipelineStage[];
  }): Promise<{
    payment: Payment;
    senderBalance: number;
    merchantBalance: number;
    replayed: boolean;
  } | null> {
    if (config.nodeEnv === 'test') return null;
    if (!supabase) {
      throw { statusCode: 503, message: 'Supabase service database is unavailable' };
    }

    const { data, error } = await supabase.rpc('process_wallet_merchant_payment', {
      p_payment_id: params.paymentId,
      p_sender_id: params.senderId,
      p_merchant_id: params.merchantId,
      p_amount: params.amount,
      p_reference_id: params.referenceId,
      p_idempotency_key: params.idempotencyKey ?? null,
      p_sender_bank_code: params.senderBankCode,
      p_receiver_bank_code: params.receiverBankCode,
      p_transfer_type: params.transferType,
      p_pipeline_stages: params.pipelineStages,
    });

    if (error) {
      logger.error(`[PaymentService] Persistent merchant settlement failed: ${error.message}`);
      throw {
        statusCode: 503,
        message: `Persistent merchant settlement failed: ${error.message}`,
      };
    }

    const result = data as {
      payment?: Payment;
      sender_balance?: number | string;
      merchant_balance?: number | string;
      replayed?: boolean;
    } | null;
    if (!result?.payment || result.sender_balance === undefined || result.merchant_balance === undefined) {
      throw { statusCode: 503, message: 'Supabase returned an invalid merchant settlement result' };
    }

    return {
      payment: result.payment,
      senderBalance: Number(result.sender_balance),
      merchantBalance: Number(result.merchant_balance),
      replayed: result.replayed === true,
    };
  }

  private emitSenderBalance(senderId: string) {
    const wallet = db.getWalletByUserId(senderId);
    const bankAcc = db.getPrimaryBankAccount(senderId);
    socketService.emitToUser(senderId, 'balance_updated', {
      userId: senderId,
      walletBalance: wallet?.balance ?? 0,
      bankBalance: bankAcc?.balance ?? 0,
    });
  }

  private async persistWalletTransfer(params: {
    paymentId: string;
    senderId: string;
    receiverId: string;
    amount: number;
    referenceId: string;
    idempotencyKey?: string;
    senderBankCode: string;
    receiverBankCode: string;
    transferType: 'INTRA_BANK' | 'INTER_BANK';
    pipelineStages: PipelineStage[];
  }): Promise<{
    payment: Payment;
    senderBalance: number;
    receiverBalance: number;
    replayed: boolean;
  } | null> {
    if (config.nodeEnv === 'test') return null;
    if (!supabase) {
      throw { statusCode: 503, message: 'Supabase service database is unavailable' };
    }

    const { data, error } = await supabase.rpc('process_wallet_transfer', {
      p_payment_id: params.paymentId,
      p_sender_id: params.senderId,
      p_receiver_id: params.receiverId,
      p_amount: params.amount,
      p_reference_id: params.referenceId,
      p_idempotency_key: params.idempotencyKey ?? null,
      p_sender_bank_code: params.senderBankCode,
      p_receiver_bank_code: params.receiverBankCode,
      p_transfer_type: params.transferType,
      p_pipeline_stages: params.pipelineStages,
    });

    if (error) {
      logger.error(`[PaymentService] Persistent wallet settlement failed: ${error.message}`);
      throw {
        statusCode: 503,
        message: `Persistent wallet settlement failed: ${error.message}`,
      };
    }

    const result = data as {
      payment?: Payment;
      sender_balance?: number | string;
      receiver_balance?: number | string;
      replayed?: boolean;
    } | null;
    if (!result?.payment || result.sender_balance === undefined || result.receiver_balance === undefined) {
      throw { statusCode: 503, message: 'Supabase returned an invalid wallet settlement result' };
    }

    return {
      payment: result.payment,
      senderBalance: Number(result.sender_balance),
      receiverBalance: Number(result.receiver_balance),
      replayed: result.replayed === true,
    };
  }

  /**
   * P2P: Send money to another registered user using the 11-stage processing pipeline
   */
  public async sendMoney(params: SendMoneyParams): Promise<PaymentReceipt> {
    this.requirePersistedPaymentMode(params.paymentMode);
    const stages: PipelineStage[] = [];
    const now = () => new Date().toISOString();

    const recordStage = (stageNum: number, name: string, status: 'SUCCESS' | 'FAILED' | 'PENDING' | 'SKIPPED', detail: string) => {
      stages.push({
        stageNumber: stageNum,
        stageName: name,
        status,
        timestamp: now(),
        detail,
      });
    };

    // Stage 1: Payment Initiation
    recordStage(1, 'Payment Initiation', 'SUCCESS', `Initiated P2P payment request for ₹${params.amount.toFixed(2)} via ${params.paymentMode}`);

    // Stage 2: Request Validation
    if (params.idempotencyKey) {
      if (config.nodeEnv === 'test') {
        const existing = db.findPaymentByIdempotencyKey(params.idempotencyKey);
        if (existing) {
          logger.info(`[PaymentService] Idempotency match found for key: ${params.idempotencyKey}`);
          recordStage(2, 'Request Validation', 'SUCCESS', 'Idempotent request matched existing transaction');
          return this.buildReceiptFromPayment(existing);
        }
      }
      const persistedExisting = await this.findPersistedPaymentByIdempotencyKey(params.idempotencyKey);
      if (persistedExisting) return this.buildReceiptFromPayment(persistedExisting);
    }

    try {
      this.validateLimits(params.senderId, params.amount);
      recordStage(2, 'Request Validation', 'SUCCESS', `Amount ₹${params.amount.toFixed(2)} passed single and daily limits validation`);
    } catch (err: any) {
      recordStage(2, 'Request Validation', 'FAILED', err.message || 'Limit validation failed');
      throw err;
    }

    // Stage 3: Recipient Verification
    let sender = config.nodeEnv === 'test' ? db.findUserById(params.senderId) : undefined;
    if (config.nodeEnv !== 'test' && supabase) {
      const { data: senderRow, error } = await supabase
        .from('users')
        .select('*')
        .eq('user_id', params.senderId)
        .maybeSingle();
      if (error) throw { statusCode: 503, message: `Could not read sender: ${error.message}` };
      sender = (senderRow as any) ?? undefined;
    }
    if (!sender || sender.status !== 'active') {
      recordStage(3, 'Recipient Verification', 'FAILED', 'Sender account invalid or inactive');
      throw { statusCode: 403, message: 'Sender account is invalid or inactive' };
    }

    let receiver: any = undefined;
    if (config.nodeEnv === 'test') {
      receiver = db.findUserByEmailOrMobile(params.receiverIdentifier);
    } else if (supabase) {
      const identifier = params.receiverIdentifier.trim();
      const { data: receiverRow, error } = await supabase
        .from('users')
        .select('*')
        .or(`email.ilike.${identifier},mobile.eq.${identifier}`)
        .limit(1)
        .maybeSingle();
      if (error) throw { statusCode: 503, message: `Could not read receiver: ${error.message}` };
      receiver = receiverRow;
    }
    if (!receiver) {
      recordStage(3, 'Recipient Verification', 'FAILED', 'Recipient not found with provided identifier');
      throw { statusCode: 404, message: 'Receiver not found with provided email or mobile number' };
    }

    if (receiver.user_id === sender.user_id) {
      recordStage(3, 'Recipient Verification', 'FAILED', 'Self-transfers are not permitted');
      throw { statusCode: 400, message: 'Self-transfers via Send Money are not permitted' };
    }

    if (receiver.status !== 'active') {
      recordStage(3, 'Recipient Verification', 'FAILED', 'Recipient account is inactive or suspended');
      throw { statusCode: 400, message: 'Receiver account is inactive or suspended' };
    }
    recordStage(3, 'Recipient Verification', 'SUCCESS', `Recipient verified: ${receiver.name} (${receiver.email})`);

    // Stage 4: Demo PIN Authentication
    const isPinValid = await comparePin(params.pin, sender.pin_hash);
    if (!isPinValid) {
      recordStage(4, 'PIN Authentication', 'FAILED', 'Invalid cryptographic PIN entered');
      throw { statusCode: 401, message: 'Invalid payment PIN entered' };
    }
    recordStage(4, 'PIN Authentication', 'SUCCESS', 'Cryptographic PIN verified successfully');

    // Stage 5: Gateway Processing
    const referenceId = generateReferenceId('TXN');
    const paymentId = uuidv4();
    recordStage(5, 'Gateway Processing', 'SUCCESS', `Assigned gateway reference: ${referenceId}`);

    // Stage 6: Bank Routing
    let senderPrimaryBank: BankAccount | undefined;
    if (config.nodeEnv === 'test') {
      senderPrimaryBank = db.getPrimaryBankAccount(sender.user_id);
    } else if (supabase) {
      const { data: primaryAccount } = await supabase
        .from('bank_accounts')
        .select('*')
        .eq('user_id', sender.user_id)
        .eq('is_primary', true)
        .maybeSingle();
      senderPrimaryBank = primaryAccount as BankAccount | undefined;
    }
    const receiverPrimaryBank = db.getPrimaryBankAccount(receiver.user_id);

    const senderBankCode = (params.senderBankCode || senderPrimaryBank?.bank_code || 'HDFC') as BankCode;
    const receiverBankCode = (receiverPrimaryBank?.bank_code || 'SBI') as BankCode;
    const isIntraBank = senderBankCode === receiverBankCode;
    const transferType: 'INTRA_BANK' | 'INTER_BANK' = isIntraBank ? 'INTRA_BANK' : 'INTER_BANK';

    recordStage(
      6,
      'Bank Routing',
      'SUCCESS',
      `Routing from ${senderBankCode} to ${receiverBankCode} (${transferType === 'INTRA_BANK' ? 'Intra-Bank Clearing' : 'Inter-Bank Switch'})`
    );

    // Stage 7: Balance Verification
    if (params.paymentMode === 'WALLET') {
      const senderWallet = await this.getWalletForSettlement(sender.user_id);
      const receiverWallet = await this.getWalletForSettlement(receiver.user_id);
      if (!senderWallet || senderWallet.status !== 'active') {
        recordStage(7, 'Balance Verification', 'FAILED', 'Sender wallet inactive');
        throw { statusCode: 400, message: 'Sender wallet is not active' };
      }
      if (!receiverWallet || receiverWallet.status !== 'active') {
        recordStage(7, 'Balance Verification', 'FAILED', 'Receiver wallet inactive');
        throw { statusCode: 400, message: 'Receiver wallet is not active' };
      }
      if (senderWallet.balance < params.amount) {
        recordStage(7, 'Balance Verification', 'FAILED', `Insufficient wallet balance: ₹${senderWallet.balance.toFixed(2)}`);
        throw { statusCode: 400, message: `Insufficient wallet balance. Available: ₹${senderWallet.balance.toFixed(2)}` };
      }
      recordStage(7, 'Balance Verification', 'SUCCESS', `Wallet balance verified (Available: ₹${senderWallet.balance.toFixed(2)})`);
    } else {
      // Using bank account balance
      if (senderPrimaryBank) {
        if (senderPrimaryBank.balance < params.amount) {
          recordStage(7, 'Balance Verification', 'FAILED', `Insufficient bank balance: ₹${senderPrimaryBank.balance.toFixed(2)}`);
          throw { statusCode: 400, message: `Insufficient bank balance. Available: ₹${senderPrimaryBank.balance.toFixed(2)}` };
        }
        recordStage(7, 'Balance Verification', 'SUCCESS', `Bank balance verified at ${senderPrimaryBank.bank_name}`);
      } else {
        recordStage(7, 'Balance Verification', 'SUCCESS', 'Simulated source authorized');
      }
    }

    // Stage 8: Transaction Authorization
    const cardLast4 = params.cardDetails?.cardNumber?.slice(-4);
    const simulatorResult = await bankSimulator.authorizePayment({
      paymentMode: params.paymentMode,
      amount: params.amount,
      receiverIdentifier: params.receiverIdentifier,
      cardLast4,
      senderBankCode,
      receiverBankCode,
      forceOutcome: params.simulatedOutcome,
      simulateDelayMs: params.simulateDelayMs,
      chaosMode: params.chaosMode,
    });

    if (simulatorResult.outcome === 'STUCK_ROLLBACK') {
      if (config.nodeEnv !== 'test') {
        throw { statusCode: 202, message: 'Payment outcome is uncertain; durable reconciliation required' };
      }
      return this.handleStuckPendingPayment({
        paymentId,
        referenceId,
        senderId: sender.user_id,
        senderName: sender.name,
        senderRole: sender.role,
        receiverId: receiver.user_id,
        counterpartyLabel: receiver.name,
        amount: params.amount,
        paymentMode: params.paymentMode,
        idempotencyKey: params.idempotencyKey,
        senderBankCode,
        receiverBankCode,
        transferType,
        simulatorResult,
        stages,
        rollbackDelayMs: params.rollbackDelayMs,
      });
    }

    if (simulatorResult.outcome !== 'APPROVED') {
      recordStage(
        8,
        'Transaction Authorization',
        'FAILED',
        `Authorization ${simulatorResult.outcome}: ${simulatorResult.responseMessage}`
      );
      recordStage(9, 'Atomic Debit & Credit', 'SKIPPED', 'Skipped due to authorization failure - no funds deducted');
      recordStage(10, 'Status Update', 'FAILED', `Payment marked FAILED (${simulatorResult.outcome})`);
      recordStage(11, 'Notification Generation', 'SUCCESS', 'Failure notification dispatched');

      const failedPayment = db.createPayment({
        payment_id: paymentId,
        sender_id: sender.user_id,
        receiver_id: receiver.user_id,
        amount: params.amount,
        payment_mode: params.paymentMode,
        status: 'FAILED',
        idempotency_key: params.idempotencyKey,
        reference_id: referenceId,
        failure_reason: simulatorResult.responseMessage,
        simulated_outcome: simulatorResult.outcome,
        sender_bank_code: senderBankCode,
        receiver_bank_code: receiverBankCode,
        transfer_type: transferType,
        pipeline_stages: stages,
        created_at: now(),
      });

      db.createTransaction({
        transaction_id: uuidv4(),
        payment_id: paymentId,
        user_id: sender.user_id,
        type: 'DEBIT',
        amount: params.amount,
        status: 'FAILED',
        reference_id: referenceId,
        failure_reason: simulatorResult.responseMessage,
        created_at: now(),
      });

      await notificationService.sendNotification({
        userId: sender.user_id,
        title: 'Payment Failed',
        message: `Payment of ₹${params.amount.toFixed(2)} to ${receiver.name} failed: ${simulatorResult.responseMessage}`,
        type: 'PAYMENT_FAILED',
        metadata: { paymentId, referenceId, failureReason: simulatorResult.responseMessage },
      });

      auditService.log({
        eventType: 'PAYMENT_FAILED',
        actorId: sender.user_id,
        actorName: sender.name,
        actorRole: sender.role,
        targetResource: `PAYMENT:${paymentId}`,
        action: 'PAYMENT_FAILED',
        details: { referenceId, amount: params.amount, reason: simulatorResult.responseMessage },
      });

      return this.buildReceiptFromPayment(failedPayment);
    }

    recordStage(8, 'Transaction Authorization', 'SUCCESS', `Authorized by switch with code ${simulatorResult.authCode}`);

    // Stage 9: Atomic Debit and Credit
    try {
      let persistentSettlement:
        | { payment: Payment; senderBalance: number; receiverBalance: number; replayed: boolean }
        | null = null;
      if (params.paymentMode === 'WALLET') {
        persistentSettlement = await this.persistWalletTransfer({
          paymentId,
          senderId: sender.user_id,
          receiverId: receiver.user_id,
          amount: params.amount,
          referenceId,
          idempotencyKey: params.idempotencyKey,
          senderBankCode,
          receiverBankCode,
          transferType,
          pipelineStages: stages,
        });
      } else if (config.nodeEnv !== 'test' && supabase) {
        let sourceId: string | undefined;
        let sourceType: 'WALLET'|'BANK_ACCOUNT'|'CARD' = 'BANK_ACCOUNT';
        if (params.paymentMode === 'CARD' || params.paymentMode === 'CREDIT_CARD') {
          const { data: card } = await supabase
            .from('simulated_credit_cards').select('card_id')
            .eq('user_id', sender.user_id).eq('card_status','ACTIVE').limit(1).maybeSingle();
          sourceId = card?.card_id;
          sourceType = 'CARD';
        } else {
          const { data: account } = await supabase
            .from('bank_accounts').select('account_id')
            .eq('user_id', sender.user_id).eq('is_primary',true).maybeSingle();
          sourceId = account?.account_id;
        }
        if (!sourceId) throw { statusCode: 400, message: 'No valid original funding source is available' };
        const payment = await this.persistCompletePayment({
          paymentId,
          senderId: sender.user_id,
          receiverId: receiver.user_id,
          amount: params.amount,
          paymentMode: params.paymentMode,
          sourceType,
          sourceId,
          referenceId,
          idempotencyKey: params.idempotencyKey,
          pipelineStages: stages,
        });
        if (payment) persistentSettlement = {
          payment,
          senderBalance: 0,
          receiverBalance: 0,
          replayed: false,
        };
      }

      if (persistentSettlement?.replayed) {
        if (config.nodeEnv === 'test') {
          db.setWalletBalance(sender.user_id, persistentSettlement.senderBalance);
          db.setWalletBalance(receiver.user_id, persistentSettlement.receiverBalance);
          db.createPayment(persistentSettlement.payment);
        }
        return this.buildReceiptFromPayment(persistentSettlement.payment);
      }
      if (config.nodeEnv !== 'test' && persistentSettlement) {
        return this.buildReceiptFromPayment(persistentSettlement.payment);
      }

      if (params.paymentMode === 'WALLET') {
        if (persistentSettlement) {
          db.setWalletBalance(sender.user_id, persistentSettlement.senderBalance);
          db.setWalletBalance(receiver.user_id, persistentSettlement.receiverBalance);
        } else {
          db.updateWalletBalance(sender.user_id, -params.amount);
          db.updateWalletBalance(receiver.user_id, params.amount);
        }
      } else if (senderPrimaryBank && receiverPrimaryBank) {
        db.updateBankAccountBalance(senderPrimaryBank.account_id, -params.amount);
        db.updateBankAccountBalance(receiverPrimaryBank.account_id, params.amount);
      } else {
        // Debit sender wallet or bank
        if (db.getWalletByUserId(sender.user_id)) {
          db.updateWalletBalance(sender.user_id, -params.amount);
        }
        if (db.getWalletByUserId(receiver.user_id)) {
          db.updateWalletBalance(receiver.user_id, params.amount);
        }
      }
      recordStage(9, 'Atomic Debit & Credit', 'SUCCESS', `Atomic settlement completed: -₹${params.amount.toFixed(2)} debit and +₹${params.amount.toFixed(2)} credit`);
    } catch (err: any) {
      recordStage(9, 'Atomic Debit & Credit', 'FAILED', `Atomic settlement failed: ${err.message}`);
      throw err;
    }

    // Stage 10: Status Update
    recordStage(10, 'Status Update', 'SUCCESS', 'Payment marked as SUCCESS in ledger');
    const payment = db.createPayment({
      payment_id: paymentId,
      sender_id: sender.user_id,
      receiver_id: receiver.user_id,
      amount: params.amount,
      payment_mode: params.paymentMode,
      status: 'SUCCESS',
      idempotency_key: params.idempotencyKey,
      reference_id: referenceId,
      simulated_outcome: 'APPROVED',
      sender_bank_code: senderBankCode,
      receiver_bank_code: receiverBankCode,
      transfer_type: transferType,
      pipeline_stages: stages,
      created_at: now(),
    });

    // Write immutable ledger entries
    db.createTransaction({
      transaction_id: uuidv4(),
      payment_id: paymentId,
      user_id: sender.user_id,
      type: 'DEBIT',
      amount: params.amount,
      status: 'SUCCESS',
      reference_id: referenceId,
      created_at: now(),
    });

    db.createTransaction({
      transaction_id: uuidv4(),
      payment_id: paymentId,
      user_id: receiver.user_id,
      type: 'CREDIT',
      amount: params.amount,
      status: 'SUCCESS',
      reference_id: referenceId,
      created_at: now(),
    });

    // Stage 11: Notification Generation
    recordStage(11, 'Notification Generation', 'SUCCESS', 'Dispatched real-time alerts to sender and receiver');

    await notificationService.sendNotification({
      userId: sender.user_id,
      title: 'Payment Successful',
      message: `₹${params.amount.toFixed(2)} sent to ${receiver.name} via ${params.paymentMode}. Ref: ${referenceId}`,
      type: 'PAYMENT_SUCCESS',
      metadata: { paymentId, referenceId, amount: params.amount },
    });

    await notificationService.sendNotification({
      userId: receiver.user_id,
      title: 'Money Received',
      message: `You received ₹${params.amount.toFixed(2)} from ${sender.name} via ${params.paymentMode}.`,
      type: 'PAYMENT_RECEIVED',
      metadata: { paymentId, referenceId, amount: params.amount },
    });

    // Real-time balance and transaction updates via Socket.IO
    const senderWallet = db.getWalletByUserId(sender.user_id);
    const receiverWallet = db.getWalletByUserId(receiver.user_id);
    const senderBankAcc = db.getPrimaryBankAccount(sender.user_id);
    const receiverBankAcc = db.getPrimaryBankAccount(receiver.user_id);

    socketService.emitToUser(sender.user_id, 'balance_updated', {
      userId: sender.user_id,
      walletBalance: senderWallet?.balance ?? 0,
      bankBalance: senderBankAcc?.balance ?? 0,
    });

    socketService.emitToUser(receiver.user_id, 'balance_updated', {
      userId: receiver.user_id,
      walletBalance: receiverWallet?.balance ?? 0,
      bankBalance: receiverBankAcc?.balance ?? 0,
    });

    const receipt = this.buildReceiptFromPayment(payment);
    socketService.emitToUser(sender.user_id, 'transaction_created', receipt);
    socketService.emitToUser(receiver.user_id, 'transaction_created', receipt);
    socketService.emitToAdmin('admin_payment_stream', payment);

    auditService.log({
      eventType: 'PAYMENT_COMPLETED',
      actorId: sender.user_id,
      actorName: sender.name,
      actorRole: sender.role,
      targetResource: `PAYMENT:${paymentId}`,
      action: 'P2P_PAYMENT_SUCCESS',
      details: { referenceId, amount: params.amount, recipient: receiver.email, mode: params.paymentMode },
    });

    return receipt;
  }

  /**
   * Pay a registered merchant with full 11-stage processing pipeline
   */
  public async payMerchant(params: PayMerchantParams): Promise<PaymentReceipt> {
    this.requirePersistedPaymentMode(params.paymentMode);
    const stages: PipelineStage[] = [];
    const now = () => new Date().toISOString();

    const recordStage = (stageNum: number, name: string, status: 'SUCCESS' | 'FAILED' | 'PENDING' | 'SKIPPED', detail: string) => {
      stages.push({
        stageNumber: stageNum,
        stageName: name,
        status,
        timestamp: now(),
        detail,
      });
    };

    recordStage(1, 'Payment Initiation', 'SUCCESS', `Initiated merchant checkout of ₹${params.amount.toFixed(2)} via ${params.paymentMode}`);

    if (params.idempotencyKey) {
      if (config.nodeEnv === 'test') {
        const existing = db.findPaymentByIdempotencyKey(params.idempotencyKey);
        if (existing) return this.buildReceiptFromPayment(existing);
      }
      const persistedExisting = await this.findPersistedPaymentByIdempotencyKey(params.idempotencyKey);
      if (persistedExisting) return this.buildReceiptFromPayment(persistedExisting);
    }

    try {
      this.validateLimits(params.senderId, params.amount);
      recordStage(2, 'Request Validation', 'SUCCESS', `Limits validated for merchant payment of ₹${params.amount.toFixed(2)}`);
    } catch (err: any) {
      recordStage(2, 'Request Validation', 'FAILED', err.message);
      throw err;
    }

    let sender = config.nodeEnv === 'test' ? db.findUserById(params.senderId) : undefined;
    if (config.nodeEnv !== 'test' && supabase) {
      const { data: senderRow, error } = await supabase
        .from('users').select('*').eq('user_id', params.senderId).maybeSingle();
      if (error) throw { statusCode: 503, message: `Could not read sender: ${error.message}` };
      sender = (senderRow as any) ?? undefined;
    }
    if (!sender || sender.status !== 'active') {
      recordStage(3, 'Recipient Verification', 'FAILED', 'Sender invalid or inactive');
      throw { statusCode: 403, message: 'Sender account is invalid or inactive' };
    }

    let merchant = config.nodeEnv === 'test' ? db.findMerchantById(params.merchantId) : undefined;
    if (config.nodeEnv !== 'test' && supabase) {
      const { data: merchantRow, error } = await supabase
        .from('merchants')
        .select('*')
        .eq('merchant_id', params.merchantId)
        .maybeSingle();
      if (error) throw { statusCode: 503, message: `Could not read merchant: ${error.message}` };
      merchant = (merchantRow as any) ?? undefined;
    }
    if (!merchant || merchant.status !== 'active') {
      recordStage(3, 'Recipient Verification', 'FAILED', 'Merchant not found or inactive');
      throw { statusCode: 404, message: 'Merchant not found or inactive' };
    }
    recordStage(3, 'Recipient Verification', 'SUCCESS', `Merchant verified: ${merchant.name} (${merchant.upi_id})`);

    const isPinValid = await comparePin(params.pin, sender.pin_hash);
    if (!isPinValid) {
      recordStage(4, 'PIN Authentication', 'FAILED', 'Invalid PIN entered');
      throw { statusCode: 401, message: 'Invalid payment PIN entered' };
    }
    recordStage(4, 'PIN Authentication', 'SUCCESS', 'PIN verified securely');

    const referenceId = generateReferenceId('TXN');
    const paymentId = uuidv4();
    recordStage(5, 'Gateway Processing', 'SUCCESS', `Assigned gateway reference: ${referenceId}`);

    let senderPrimaryBank: BankAccount | undefined;
    if (config.nodeEnv === 'test') {
      senderPrimaryBank = db.getPrimaryBankAccount(sender.user_id);
    } else if (supabase) {
      const { data: primaryAccount } = await supabase
        .from('bank_accounts')
        .select('*')
        .eq('user_id', sender.user_id)
        .eq('is_primary', true)
        .maybeSingle();
      senderPrimaryBank = primaryAccount as BankAccount | undefined;
    }
    const senderBankCode = (params.senderBankCode || senderPrimaryBank?.bank_code || 'HDFC') as BankCode;
    const receiverBankCode = (merchant.bank_code || 'ICICI') as BankCode;
    const isIntraBank = senderBankCode === receiverBankCode;
    const transferType: 'INTRA_BANK' | 'INTER_BANK' = isIntraBank ? 'INTRA_BANK' : 'INTER_BANK';

    recordStage(6, 'Bank Routing', 'SUCCESS', `Merchant clearing route: ${senderBankCode} -> ${receiverBankCode} (${transferType})`);

    if (params.paymentMode === 'WALLET') {
      const senderWallet = await this.getWalletForSettlement(sender.user_id);
      if (!senderWallet || senderWallet.status !== 'active') {
        recordStage(7, 'Balance Verification', 'FAILED', 'Sender wallet inactive');
        throw { statusCode: 400, message: 'Sender wallet is not active' };
      }
      if (senderWallet.balance < params.amount) {
        recordStage(7, 'Balance Verification', 'FAILED', 'Insufficient wallet balance');
        throw { statusCode: 400, message: `Insufficient wallet balance. Available: ₹${senderWallet.balance.toFixed(2)}` };
      }
      recordStage(7, 'Balance Verification', 'SUCCESS', `Wallet balance verified: ₹${senderWallet.balance.toFixed(2)}`);
    } else {
      if (senderPrimaryBank && senderPrimaryBank.balance < params.amount) {
        recordStage(7, 'Balance Verification', 'FAILED', 'Insufficient bank balance');
        throw { statusCode: 400, message: `Insufficient bank balance. Available: ₹${senderPrimaryBank.balance.toFixed(2)}` };
      }
      recordStage(7, 'Balance Verification', 'SUCCESS', 'Source balance verified');
    }

    const cardLast4 = params.cardDetails?.cardNumber?.slice(-4);
    const simulatorResult = await bankSimulator.authorizePayment({
      paymentMode: params.paymentMode,
      amount: params.amount,
      receiverIdentifier: merchant.upi_id,
      cardLast4,
      senderBankCode,
      receiverBankCode,
      forceOutcome: params.simulatedOutcome,
      simulateDelayMs: params.simulateDelayMs,
      chaosMode: params.chaosMode,
    });

    if (simulatorResult.outcome === 'STUCK_ROLLBACK') {
      if (config.nodeEnv !== 'test') {
        throw { statusCode: 202, message: 'Payment outcome is uncertain; durable reconciliation required' };
      }
      return this.handleStuckPendingPayment({
        paymentId,
        referenceId,
        senderId: sender.user_id,
        senderName: sender.name,
        senderRole: sender.role,
        merchantId: merchant.merchant_id,
        counterpartyLabel: merchant.name,
        amount: params.amount,
        paymentMode: params.paymentMode,
        idempotencyKey: params.idempotencyKey,
        senderBankCode,
        receiverBankCode,
        transferType,
        simulatorResult,
        stages,
        rollbackDelayMs: params.rollbackDelayMs,
      });
    }

    if (simulatorResult.outcome !== 'APPROVED') {
      recordStage(8, 'Transaction Authorization', 'FAILED', `Declined: ${simulatorResult.responseMessage}`);
      recordStage(9, 'Atomic Debit & Credit', 'SKIPPED', 'Skipped due to decline - zero debit');
      recordStage(10, 'Status Update', 'FAILED', 'Marked FAILED in ledger');
      recordStage(11, 'Notification Generation', 'SUCCESS', 'Failure notification sent');

      const failedPayment = db.createPayment({
        payment_id: paymentId,
        sender_id: sender.user_id,
        merchant_id: merchant.merchant_id,
        amount: params.amount,
        payment_mode: params.paymentMode,
        status: 'FAILED',
        idempotency_key: params.idempotencyKey,
        reference_id: referenceId,
        failure_reason: simulatorResult.responseMessage,
        simulated_outcome: simulatorResult.outcome,
        sender_bank_code: senderBankCode,
        receiver_bank_code: receiverBankCode,
        transfer_type: transferType,
        pipeline_stages: stages,
        created_at: now(),
      });

      db.createTransaction({
        transaction_id: uuidv4(),
        payment_id: paymentId,
        user_id: sender.user_id,
        type: 'DEBIT',
        amount: params.amount,
        status: 'FAILED',
        reference_id: referenceId,
        failure_reason: simulatorResult.responseMessage,
        created_at: now(),
      });

      await notificationService.sendNotification({
        userId: sender.user_id,
        title: 'Merchant Payment Failed',
        message: `Payment of ₹${params.amount.toFixed(2)} to ${merchant.name} failed: ${simulatorResult.responseMessage}`,
        type: 'PAYMENT_FAILED',
        metadata: { paymentId, referenceId, failureReason: simulatorResult.responseMessage },
      });

      return this.buildReceiptFromPayment(failedPayment);
    }

    recordStage(8, 'Transaction Authorization', 'SUCCESS', `Authorized by switch with code ${simulatorResult.authCode}`);

    let persistentSettlement:
      | { payment: Payment; senderBalance: number; merchantBalance: number; replayed: boolean }
      | null = null;
    if (config.nodeEnv !== 'test') {
      if (params.paymentMode === 'WALLET') {
        persistentSettlement = await this.persistWalletMerchantPayment({
          paymentId,
          senderId: sender.user_id,
          merchantId: merchant.merchant_id,
          amount: params.amount,
          referenceId,
          idempotencyKey: params.idempotencyKey,
          senderBankCode,
          receiverBankCode,
          transferType,
          pipelineStages: stages,
        });
      } else if (supabase) {
        let sourceId: string | undefined;
        let sourceType: 'WALLET'|'BANK_ACCOUNT'|'CARD' = 'BANK_ACCOUNT';
        if (params.paymentMode === 'CARD' || params.paymentMode === 'CREDIT_CARD') {
          const { data: card } = await supabase
            .from('simulated_credit_cards')
            .select('card_id')
            .eq('user_id', sender.user_id)
            .eq('card_status', 'ACTIVE')
            .limit(1)
            .maybeSingle();
          sourceId = card?.card_id;
          sourceType = 'CARD';
        } else {
          const { data: account } = await supabase
            .from('bank_accounts')
            .select('account_id')
            .eq('user_id', sender.user_id)
            .eq('is_primary', true)
            .maybeSingle();
          sourceId = account?.account_id;
        }
        if (!sourceId) throw { statusCode: 400, message: 'No valid original funding source is available' };
        const payment = await this.persistCompletePayment({
          paymentId,
          senderId: sender.user_id,
          merchantId: merchant.merchant_id,
          amount: params.amount,
          paymentMode: params.paymentMode,
          sourceType,
          sourceId,
          referenceId,
          idempotencyKey: params.idempotencyKey,
          pipelineStages: stages,
        });
        if (payment) persistentSettlement = {
          payment,
          senderBalance: 0,
          merchantBalance: Number(merchant.balance) + params.amount,
          replayed: false,
        };
      }
    }

    if (persistentSettlement?.replayed) {
      if (config.nodeEnv === 'test') {
        db.setWalletBalance(sender.user_id, persistentSettlement.senderBalance);
        db.setMerchantBalance(merchant.merchant_id, persistentSettlement.merchantBalance);
        db.createPayment(persistentSettlement.payment);
      }
      return this.buildReceiptFromPayment(persistentSettlement.payment);
    }
    if (config.nodeEnv !== 'test' && persistentSettlement) {
      return this.buildReceiptFromPayment(persistentSettlement.payment);
    }

    // Debit sender
    if (persistentSettlement) {
      db.setWalletBalance(sender.user_id, persistentSettlement.senderBalance);
    } else if (params.paymentMode === 'WALLET') {
      db.updateWalletBalance(sender.user_id, -params.amount);
    } else if (senderPrimaryBank) {
      db.updateBankAccountBalance(senderPrimaryBank.account_id, -params.amount);
    }
    if (persistentSettlement) {
      db.setMerchantBalance(merchant.merchant_id, persistentSettlement.merchantBalance);
    } else {
      db.updateMerchantBalance(merchant.merchant_id, params.amount);
    }
    recordStage(9, 'Atomic Debit & Credit', 'SUCCESS', `Settled ₹${params.amount.toFixed(2)} to merchant account`);

    recordStage(10, 'Status Update', 'SUCCESS', 'Transaction recorded as SUCCESS');
    const payment = db.createPayment({
      payment_id: paymentId,
      sender_id: sender.user_id,
      merchant_id: merchant.merchant_id,
      amount: params.amount,
      payment_mode: params.paymentMode,
      status: 'SUCCESS',
      idempotency_key: params.idempotencyKey,
      reference_id: referenceId,
      simulated_outcome: 'APPROVED',
      sender_bank_code: senderBankCode,
      receiver_bank_code: receiverBankCode,
      transfer_type: transferType,
      pipeline_stages: stages,
      created_at: now(),
    });

    db.createTransaction({
      transaction_id: uuidv4(),
      payment_id: paymentId,
      user_id: sender.user_id,
      type: 'DEBIT',
      amount: params.amount,
      status: 'SUCCESS',
      reference_id: referenceId,
      created_at: now(),
    });

    recordStage(11, 'Notification Generation', 'SUCCESS', 'Dispatching confirmation alerts');

    await notificationService.sendNotification({
      userId: sender.user_id,
      title: 'Merchant Payment Successful',
      message: `₹${params.amount.toFixed(2)} paid to ${merchant.name} via ${params.paymentMode}. Ref: ${referenceId}`,
      type: 'PAYMENT_SUCCESS',
      metadata: { paymentId, referenceId, merchantName: merchant.name },
    });

    const merchantUser = db.findUserByMerchantId(merchant.merchant_id);
    if (merchantUser) {
      await notificationService.sendNotification({
        userId: merchantUser.user_id,
        title: 'Merchant Payment Received',
        message: `₹${params.amount.toFixed(2)} received from ${sender.name} via ${params.paymentMode}. Ref: ${referenceId}`,
        type: 'PAYMENT_RECEIVED',
        metadata: { paymentId, referenceId, senderName: sender.name },
      });
    }

    const senderWallet = db.getWalletByUserId(sender.user_id);
    const senderBankAcc = db.getPrimaryBankAccount(sender.user_id);

    socketService.emitToUser(sender.user_id, 'balance_updated', {
      userId: sender.user_id,
      walletBalance: senderWallet?.balance ?? 0,
      bankBalance: senderBankAcc?.balance ?? 0,
    });

    const receipt = this.buildReceiptFromPayment(payment);
    socketService.emitToUser(sender.user_id, 'transaction_created', receipt);
    socketService.emitToAdmin('admin_payment_stream', payment);

    auditService.log({
      eventType: 'PAYMENT_COMPLETED',
      actorId: sender.user_id,
      actorName: sender.name,
      actorRole: sender.role,
      targetResource: `PAYMENT:${paymentId}`,
      action: 'MERCHANT_PAYMENT_SUCCESS',
      details: { referenceId, amount: params.amount, merchant: merchant.name },
    });

    return receipt;
  }

  /**
   * Handle a payment that gets stuck mid-clearing in PENDING state and automatically rolls back via Saga compensation
   */
  private async handleStuckPendingPayment(ctx: {
    paymentId: string;
    referenceId: string;
    senderId: string;
    senderName: string;
    senderRole: UserRole;
    receiverId?: string;
    merchantId?: string;
    counterpartyLabel: string;
    amount: number;
    paymentMode: PaymentMode;
    idempotencyKey?: string;
    senderBankCode: BankCode;
    receiverBankCode: BankCode;
    transferType: 'INTRA_BANK' | 'INTER_BANK';
    simulatorResult: SimulatorResponse;
    stages: PipelineStage[];
    rollbackDelayMs?: number;
  }): Promise<PaymentReceipt> {
    const now = () => new Date().toISOString();
    const rollbackDelayMs = ctx.rollbackDelayMs ?? 5500;
    const rollbackAt = new Date(Date.now() + rollbackDelayMs).toISOString();

    ctx.stages.push({
      stageNumber: 8,
      stageName: 'Transaction Authorization',
      status: 'SUCCESS',
      timestamp: now(),
      detail: `Issuing debit held (${ctx.simulatorResult.authCode}); awaiting beneficiary switch ACK`,
    });

    // Debit sender into clearing escrow hold (receiver is NOT credited)
    this.debitSenderSource(ctx.senderId, ctx.paymentMode, ctx.amount);

    ctx.stages.push({
      stageNumber: 9,
      stageName: 'Atomic Debit & Credit',
      status: 'PENDING',
      timestamp: now(),
      detail: `Debited ₹${ctx.amount.toFixed(2)} into clearing escrow; waiting on ${ctx.receiverBankCode} credit ACK`,
    });
    ctx.stages.push({
      stageNumber: 10,
      stageName: 'Status Update',
      status: 'PENDING',
      timestamp: now(),
      detail: `Payment stuck in PENDING state — monitoring switch (auto-rollback in ${(rollbackDelayMs / 1000).toFixed(1)}s)`,
    });
    ctx.stages.push({
      stageNumber: 11,
      stageName: 'Notification Generation',
      status: 'PENDING',
      timestamp: now(),
      detail: 'Dispatched processing/pending alert; Saga auto-rollback timer armed',
    });

    const pendingPayment = db.createPayment({
      payment_id: ctx.paymentId,
      sender_id: ctx.senderId,
      receiver_id: ctx.receiverId ?? null,
      merchant_id: ctx.merchantId ?? null,
      amount: ctx.amount,
      payment_mode: ctx.paymentMode,
      status: 'PENDING',
      idempotency_key: ctx.idempotencyKey,
      reference_id: ctx.referenceId,
      failure_reason: `Payment stuck at ${ctx.receiverBankCode} clearing switch; awaiting confirmation or auto-rollback`,
      simulated_outcome: 'STUCK_ROLLBACK',
      sender_bank_code: ctx.senderBankCode,
      receiver_bank_code: ctx.receiverBankCode,
      transfer_type: ctx.transferType,
      pipeline_stages: ctx.stages,
      reversal_status: 'INITIATED',
      rollback_eta_ms: rollbackDelayMs,
      rollback_at: rollbackAt,
      created_at: now(),
    });

    db.createTransaction({
      transaction_id: uuidv4(),
      payment_id: ctx.paymentId,
      user_id: ctx.senderId,
      type: 'DEBIT',
      amount: ctx.amount,
      status: 'PENDING',
      reference_id: ctx.referenceId,
      failure_reason: 'Funds held in clearing escrow (PENDING)',
      created_at: now(),
    });

    await notificationService.sendNotification({
      userId: ctx.senderId,
      title: 'Payment Processing (Pending)',
      message: `₹${ctx.amount.toFixed(2)} to ${ctx.counterpartyLabel} is stuck in clearing. Monitoring switch for settlement or automatic rollback.`,
      type: 'PAYMENT_PENDING',
      metadata: { paymentId: ctx.paymentId, referenceId: ctx.referenceId, rollbackAt },
    });

    this.emitSenderBalance(ctx.senderId);
    const receipt = this.buildReceiptFromPayment(pendingPayment);
    socketService.emitToUser(ctx.senderId, 'transaction_created', receipt);
    socketService.emitToAdmin('admin_payment_stream', pendingPayment);

    auditService.log({
      eventType: 'PAYMENT_STUCK_PENDING',
      actorId: ctx.senderId,
      actorName: ctx.senderName,
      actorRole: ctx.senderRole,
      targetResource: `PAYMENT:${ctx.paymentId}`,
      action: 'PAYMENT_STUCK_IN_CLEARING',
      details: {
        referenceId: ctx.referenceId,
        amount: ctx.amount,
        counterparty: ctx.counterpartyLabel,
        rollbackDelayMs,
      },
    });

    // Schedule mid-flight polling update & automatic Saga rollback
    const midDelay = Math.max(100, Math.floor(rollbackDelayMs * 0.45));
    const midTimer = setTimeout(() => {
      const current = db.findPaymentById(ctx.paymentId);
      if (!current || current.status !== 'PENDING') return;
      const updatedStages = (current.pipeline_stages || []).map((st) =>
        st.stageNumber === 10
          ? {
              ...st,
              timestamp: new Date().toISOString(),
              detail: `Beneficiary switch (${ctx.receiverBankCode}) ACK retry timed out — escalating to Saga Auto-Rollback...`,
            }
          : st
      );
      const updated = db.updatePayment(ctx.paymentId, { pipeline_stages: updatedStages });
      socketService.emitToUser(ctx.senderId, 'payment_status_updated', this.buildReceiptFromPayment(updated));
    }, midDelay);

    const rollbackTimer = setTimeout(() => {
      void this.executeAutoRollback(ctx.paymentId);
    }, rollbackDelayMs);

    midTimer.unref?.();
    rollbackTimer.unref?.();
    this.pendingRollbackTimers.set(ctx.paymentId, { midTimer, rollbackTimer });

    return receipt;
  }

  /**
   * Executes the compensating Saga rollback for a stuck PENDING payment
   */
  public async executeAutoRollback(
    paymentId: string,
    customReason?: string
  ): Promise<PaymentReceipt | null> {
    this.clearRollbackTimers(paymentId);

    const payment = db.findPaymentById(paymentId);
    if (!payment || payment.status !== 'PENDING') {
      return payment ? this.buildReceiptFromPayment(payment) : null;
    }

    const sender = db.findUserById(payment.sender_id);
    if (!sender) return null;

    const now = new Date().toISOString();
    const reversalReason =
      customReason || 'Automatic Saga rollback after beneficiary clearing switch timed out (no credit occurred)';

    // 1. Restore debited funds back to sender
    this.creditSenderSource(sender.user_id, payment.payment_mode, payment.amount);

    // 2. Mark original PENDING DEBIT ledger entry as FAILED
    const linkedTxns = db.getTransactionsByPaymentId(payment.payment_id);
    linkedTxns.forEach((t) => {
      if (t.type === 'DEBIT' && t.status === 'PENDING') {
        db.updateTransaction(t.transaction_id, {
          status: 'FAILED',
          failure_reason: 'Clearing switch timed out — auto-rolled back',
        });
      }
    });

    // 3. Record immutable REVERSAL credit transaction
    db.createTransaction({
      transaction_id: uuidv4(),
      payment_id: payment.payment_id,
      user_id: sender.user_id,
      type: 'REVERSAL',
      amount: payment.amount,
      status: 'SUCCESS',
      reference_id: `REV-${payment.reference_id}`,
      failure_reason: reversalReason,
      created_at: now,
    });

    // 4. Update pipeline stages to reflect rollback completion
    const updatedStages = (payment.pipeline_stages || []).map((st) => {
      if (st.stageNumber === 9) {
        return {
          ...st,
          status: 'FAILED' as const,
          timestamp: now,
          detail: 'Beneficiary bank credit ACK timed out — clearing escrow released',
        };
      }
      if (st.stageNumber === 10) {
        return {
          ...st,
          status: 'SUCCESS' as const,
          timestamp: now,
          detail: `Saga Auto-Rollback completed: ₹${payment.amount.toFixed(2)} restored to ${payment.payment_mode}`,
        };
      }
      if (st.stageNumber === 11) {
        return {
          ...st,
          status: 'SUCCESS' as const,
          timestamp: now,
          detail: 'Auto-rollback & balance restoration notifications dispatched',
        };
      }
      return st;
    });

    // 5. Update payment status to REVERSED
    const updatedPayment = db.updatePayment(payment.payment_id, {
      status: 'REVERSED',
      reversal_status: 'REVERSED',
      reversal_reason: reversalReason,
      failure_reason: 'Stuck in clearing switch — safely auto-rolled back to source',
      rollback_at: null,
      pipeline_stages: updatedStages,
    });

    // 6. Send notification
    await notificationService.sendNotification({
      userId: sender.user_id,
      title: 'Payment Auto-Rolled Back',
      message: `₹${payment.amount.toFixed(2)} was stuck in clearing and has been automatically rolled back to your account. Ref: ${payment.reference_id}`,
      type: 'PAYMENT_AUTO_ROLLED_BACK',
      metadata: { paymentId: payment.payment_id, referenceId: payment.reference_id, amount: payment.amount },
    });

    // 7. Emit real-time updates
    this.emitSenderBalance(sender.user_id);
    const receipt = this.buildReceiptFromPayment(updatedPayment);
    socketService.emitToUser(sender.user_id, 'payment_status_updated', receipt);
    socketService.emitToUser(sender.user_id, 'transaction_created', receipt);
    socketService.emitToAdmin('admin_payment_stream', updatedPayment);

    auditService.log({
      eventType: 'PAYMENT_AUTO_ROLLED_BACK',
      actorId: 'SYSTEM',
      actorName: 'Saga Rollback Engine',
      actorRole: 'admin',
      targetResource: `PAYMENT:${payment.payment_id}`,
      action: 'AUTO_ROLLBACK_STUCK_PAYMENT',
      details: {
        referenceId: payment.reference_id,
        amount: payment.amount,
        sender: sender.email,
        reason: reversalReason,
      },
    });

    logger.info(`[PaymentService] Auto-rollback completed for stuck payment ${payment.reference_id}`);
    return receipt;
  }

  /**
   * Controlled Reversal Mechanism: Reverses a debited transaction if credit failed or requested
   */
  public async reverseTransaction(params: {
    paymentId: string;
    reason?: string;
    requestingUserId: string;
    isAdmin?: boolean;
  }): Promise<PaymentReceipt> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data: paymentRow, error } = await supabase
        .from('payments').select('*').eq('payment_id', params.paymentId).maybeSingle();
      if (error) throw { statusCode: 503, message: `Could not read payment: ${error.message}` };
      if (!paymentRow) throw { statusCode: 404, message: 'Payment not found' };
      if (paymentRow.sender_id !== params.requestingUserId && !params.isAdmin) {
        throw { statusCode: 403, message: 'You are not authorized to reverse this payment' };
      }
      if (paymentRow.reversal_status === 'REVERSED' || paymentRow.status === 'REVERSED') {
        throw { statusCode: 409, message: 'This payment has already been reversed' };
      }
      const { error: reversalError } = await supabase.rpc('process_payment_reversal', {
        p_reversal_id: uuidv4(),
        p_payment_id: params.paymentId,
        p_reason: params.reason ?? 'Authorized manual reversal',
      });
      if (reversalError) throw { statusCode: 503, message: `Payment reversal failed: ${reversalError.message}` };
      const { data: reversed } = await supabase
        .from('payments').select('*').eq('payment_id', params.paymentId).maybeSingle();
      if (!reversed) throw { statusCode: 503, message: 'Reversed payment could not be reloaded' };
      return this.buildReceiptFromPayment({ ...reversed, amount: Number(reversed.amount) } as Payment);
    }

    const payment = db.findPaymentById(params.paymentId);
    if (!payment) {
      throw { statusCode: 404, message: 'Payment record not found for reversal' };
    }

    if (!params.isAdmin && payment.sender_id !== params.requestingUserId) {
      throw { statusCode: 403, message: 'Unauthorized to reverse this transaction' };
    }

    if (payment.status === 'REVERSED') {
      throw { statusCode: 400, message: 'Transaction has already been reversed' };
    }

    if (payment.status === 'FAILED') {
      throw { statusCode: 400, message: 'Failed transactions were never debited and cannot be reversed' };
    }

    // If payment is stuck in PENDING, cancel pending auto-rollback timer and execute rollback cleanly
    if (payment.status === 'PENDING') {
      const rolledBack = await this.executeAutoRollback(
        payment.payment_id,
        params.reason || 'Manual reversal triggered while payment was pending in clearing'
      );
      return rolledBack!;
    }

    const sender = db.findUserById(payment.sender_id);
    if (!sender) {
      throw { statusCode: 404, message: 'Original sender not found' };
    }

    const reversalReason = params.reason || 'Controlled gateway reversal due to incomplete settlement';

    // 1. Credit funds back to sender
    this.creditSenderSource(sender.user_id, payment.payment_mode, payment.amount);

    // 2. If receiver was credited in P2P, debit them
    if (payment.receiver_id) {
      const receiver = db.findUserById(payment.receiver_id);
      if (receiver) {
        if (payment.payment_mode === 'WALLET') {
          db.updateWalletBalance(receiver.user_id, -payment.amount);
        } else {
          const recAcc = db.getPrimaryBankAccount(receiver.user_id);
          if (recAcc) {
            db.updateBankAccountBalance(recAcc.account_id, -payment.amount);
          }
        }
      }
    }

    // 3. Update payment status
    db.updatePayment(payment.payment_id, {
      status: 'REVERSED',
      reversal_status: 'REVERSED',
      reversal_reason: reversalReason,
    });

    // 4. Create ledger reversal transaction
    db.createTransaction({
      transaction_id: uuidv4(),
      payment_id: payment.payment_id,
      user_id: sender.user_id,
      type: 'REVERSAL',
      amount: payment.amount,
      status: 'SUCCESS',
      reference_id: `REV-${payment.reference_id}`,
      failure_reason: reversalReason,
      created_at: new Date().toISOString(),
    });

    // 5. Send notification
    await notificationService.sendNotification({
      userId: sender.user_id,
      title: 'Payment Reversed & Refunded',
      message: `₹${payment.amount.toFixed(2)} was restored to your account. Ref: ${payment.reference_id}`,
      type: 'REVERSAL_PROCESSED',
      metadata: { paymentId: payment.payment_id, amount: payment.amount },
    });

    // 6. Real-time updates
    this.emitSenderBalance(sender.user_id);
    const updatedReceipt = this.buildReceiptFromPayment(db.findPaymentById(payment.payment_id)!);
    socketService.emitToUser(sender.user_id, 'payment_status_updated', updatedReceipt);

    auditService.log({
      eventType: 'PAYMENT_REVERSED',
      actorId: params.requestingUserId,
      actorName: params.isAdmin ? 'System Administrator' : sender.name,
      actorRole: params.isAdmin ? 'admin' : 'customer',
      targetResource: `PAYMENT:${payment.payment_id}`,
      action: 'REVERSE_TRANSACTION',
      details: { referenceId: payment.reference_id, amount: payment.amount, reason: reversalReason },
    });

    return updatedReceipt;
  }

  /**
   * Safe Reconciliation for Uncertain / Pending Transactions
   */
  public async reconcilePayment(paymentId: string): Promise<PaymentReceipt> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data: payment, error } = await supabase
        .from('payments').select('*').eq('payment_id', paymentId).maybeSingle();
      if (error) throw { statusCode: 503, message: `Could not read payment: ${error.message}` };
      if (!payment) throw { statusCode: 404, message: 'Payment not found' };
      if (payment.status === 'PENDING' || payment.lifecycle_status === 'PENDING') {
        await supabase.from('reconciliation_records').insert({
          discrepancy_type: 'PENDING_PAYMENT',
          payment_id: paymentId,
          actual_value: Number(payment.amount),
          details: { lifecycleStatus: payment.lifecycle_status ?? payment.status },
        });
      }
      return this.buildReceiptFromPayment({ ...payment, amount: Number(payment.amount) } as Payment);
    }

    this.clearRollbackTimers(paymentId);

    const payment = db.findPaymentById(paymentId);
    if (!payment) {
      throw { statusCode: 404, message: 'Payment not found' };
    }

    if (payment.status !== 'PENDING') {
      return this.buildReceiptFromPayment(payment);
    }

    // If funds were debited into escrow (STUCK_ROLLBACK), execute safe Saga rollback
    if (payment.simulated_outcome === 'STUCK_ROLLBACK') {
      const rolledBack = await this.executeAutoRollback(
        payment.payment_id,
        'Reconciliation engine confirmed clearing stall and executed safe Saga rollback'
      );
      return rolledBack!;
    }

    // Safely query switch - resolve to FAILED to prevent phantom debits
    const resolvedStatus = 'FAILED';
    const reason = 'Reconciliation determined switch timeout; marked safely as FAILED without balance deduction';

    db.updatePayment(payment.payment_id, {
      status: resolvedStatus,
      failure_reason: reason,
    });

    auditService.log({
      eventType: 'RECONCILIATION_RUN',
      actorId: 'SYSTEM',
      actorName: 'Gateway Reconciliation Engine',
      actorRole: 'admin',
      targetResource: `PAYMENT:${payment.payment_id}`,
      action: 'RECONCILE_PENDING_PAYMENT',
      details: { referenceId: payment.reference_id, resolvedStatus, reason },
    });

    return this.buildReceiptFromPayment(db.findPaymentById(payment.payment_id)!);
  }

  public async getPaymentDetails(paymentId: string, requestingUserId: string, isAdmin = false): Promise<PaymentReceipt> {
    const payment = db.findPaymentById(paymentId);
    if (!payment) {
      throw { statusCode: 404, message: 'Payment record not found' };
    }

    if (!isAdmin && payment.sender_id !== requestingUserId && payment.receiver_id !== requestingUserId) {
      throw { statusCode: 403, message: 'Access denied: You are not authorized to view this payment' };
    }

    return this.buildReceiptFromPayment(payment);
  }

  public async getAllMerchants() {
    return db.getAllMerchants();
  }

  private validateLimits(userId: string, amount: number) {
    if (amount <= 0) {
      throw { statusCode: 400, message: 'Payment amount must be greater than zero' };
    }

    if (amount > config.maxSingleTransactionLimit) {
      throw {
        statusCode: 400,
        message: `Transaction exceeds maximum single limit of ₹${config.maxSingleTransactionLimit.toLocaleString('en-IN')}`,
      };
    }
    if (config.nodeEnv !== 'test') {
      return;
    }

    const today = new Date().toISOString().slice(0, 10);
    const userTxns = db.getTransactionsByUserId(userId);
    const todayDebits = userTxns
      .filter((t) => t.type === 'DEBIT' && t.status === 'SUCCESS' && t.created_at.startsWith(today))
      .reduce((sum, t) => sum + t.amount, 0);

    if (todayDebits + amount > config.maxDailyTransactionLimit) {
      throw {
        statusCode: 400,
        message: `Daily transaction limit of ₹${config.maxDailyTransactionLimit.toLocaleString('en-IN')} exceeded`,
      };
    }
  }

  public buildReceiptFromPayment(payment: Payment): PaymentReceipt {
    if (config.nodeEnv !== 'test') {
      return {
        paymentId: payment.payment_id,
        referenceId: payment.reference_id,
        amount: Number(payment.amount),
        paymentMode: payment.payment_mode,
        status: payment.status,
        sender: {
          userId: payment.sender_id,
          name: 'PaySim Customer',
          email: '',
        },
        receiver: payment.receiver_id
          ? { userId: payment.receiver_id, name: 'PaySim Recipient', email: '' }
          : null,
        merchant: payment.merchant_id
          ? { merchantId: payment.merchant_id, name: 'PaySim Merchant', upiId: '' }
          : null,
        transferType: payment.transfer_type,
        simulatorResponse: {
          outcome: (payment.simulated_outcome as SimulatorOutcome) || 'APPROVED',
          authCode: 'PAYSIM-AUTH',
          responseCode: payment.status === 'SUCCESS' ? '00' : 'XX',
          responseMessage: payment.status === 'SUCCESS' ? 'Approved' : payment.failure_reason || 'Processing',
          networkTimestamp: payment.created_at,
          simulatedGateway: 'PAYSIM',
          transferType: payment.transfer_type || 'INTER_BANK',
          latencyMs: 0,
        },
        pipelineStages: (payment.pipeline_stages as PipelineStage[]) || [],
        failureReason: payment.failure_reason,
        reversalStatus: payment.reversal_status,
        reversalReason: payment.reversal_reason,
        rollbackEtaMs: payment.rollback_eta_ms,
        rollbackAt: payment.rollback_at,
        createdAt: payment.created_at,
      };
    }
    const sender = db.findUserById(payment.sender_id)!;
    const receiver = payment.receiver_id ? db.findUserById(payment.receiver_id) : null;
    const merchant = payment.merchant_id ? db.findMerchantById(payment.merchant_id) : null;

    const senderBank = db.getPrimaryBankAccount(sender.user_id);
    const receiverBank = receiver ? db.getPrimaryBankAccount(receiver.user_id) : null;

    return {
      paymentId: payment.payment_id,
      referenceId: payment.reference_id,
      amount: payment.amount,
      paymentMode: payment.payment_mode,
      status: payment.status,
      sender: {
        userId: sender.user_id,
        name: sender.name,
        email: sender.email,
        bankCode: (payment.sender_bank_code as string) || senderBank?.bank_code,
        accountNumber: senderBank?.account_number,
      },
      receiver: receiver
        ? {
            userId: receiver.user_id,
            name: receiver.name,
            email: receiver.email,
            bankCode: (payment.receiver_bank_code as string) || receiverBank?.bank_code,
            accountNumber: receiverBank?.account_number,
          }
        : null,
      merchant: merchant
        ? {
            merchantId: merchant.merchant_id,
            name: merchant.name,
            upiId: merchant.upi_id,
            bankCode: merchant.bank_code,
          }
        : null,
      transferType: payment.transfer_type || 'INTER_BANK',
      simulatorResponse: {
        outcome:
          (payment.simulated_outcome as SimulatorOutcome) ||
          (payment.status === 'SUCCESS' ? 'APPROVED' : payment.status === 'PENDING' ? 'STUCK_ROLLBACK' : 'DECLINED'),
        authCode:
          payment.status === 'SUCCESS'
            ? `AUTH-${payment.reference_id.slice(-6)}`
            : payment.status === 'PENDING' || payment.simulated_outcome === 'STUCK_ROLLBACK'
            ? `HOLD-${payment.reference_id.slice(-6)}`
            : 'NONE',
        responseCode:
          payment.status === 'SUCCESS'
            ? '00'
            : payment.status === 'PENDING'
            ? '09'
            : payment.status === 'REVERSED'
            ? '92'
            : payment.simulated_outcome === 'TIMEOUT'
            ? '91'
            : payment.simulated_outcome === 'BANK_UNAVAILABLE'
            ? '96'
            : '51',
        responseMessage: payment.reversal_reason || payment.failure_reason || 'Simulated response recorded',
        networkTimestamp: payment.created_at,
        simulatedGateway:
          payment.transfer_type === 'INTRA_BANK'
            ? 'INTRA-BANK-SWITCH'
            : payment.payment_mode === 'UPI'
            ? 'NPCI-UPI-SIMULATOR'
            : 'VISA-SIM-GATEWAY',
        transferType: payment.transfer_type || 'INTER_BANK',
        latencyMs: 150,
      },
      pipelineStages: payment.pipeline_stages || [],
      failureReason: payment.failure_reason,
      reversalStatus: payment.reversal_status,
      reversalReason: payment.reversal_reason,
      rollbackEtaMs: payment.rollback_eta_ms,
      rollbackAt: payment.rollback_at,
      createdAt: payment.created_at,
    };
  }
}

export const paymentService = new PaymentService();
