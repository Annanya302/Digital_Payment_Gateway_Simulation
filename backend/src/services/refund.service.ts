import { v4 as uuidv4 } from 'uuid';
import { db, supabase } from '../config/database.js';
import { config } from '../config/env.js';
import { BankAccount, Payment, Refund, Transaction } from '../types/models.js';
import { generateReferenceId } from '../utils/idGenerator.js';
import { notificationService } from './notification.service.js';

export class RefundService {
  public async requestRefund(params: {
    paymentId: string;
    userId: string;
    reason: string;
    amount?: number;
  }): Promise<{ refund: Refund }> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data: paymentRow, error: paymentError } = await supabase
        .from('payments')
        .select('*')
        .eq('payment_id', params.paymentId)
        .maybeSingle();
      if (paymentError) throw { statusCode: 503, message: `Could not read payment: ${paymentError.message}` };
      if (!paymentRow) throw { statusCode: 404, message: 'Original payment record not found' };
      if (paymentRow.sender_id !== params.userId) throw { statusCode: 403, message: 'You are not authorized to request a refund for this payment' };
      let approverId: string | undefined;
      if (paymentRow.merchant_id) {
        const { data: merchantUser } = await supabase
          .from('users')
          .select('user_id')
          .eq('merchant_id', paymentRow.merchant_id)
          .maybeSingle();
        approverId = merchantUser?.user_id;
      } else if (paymentRow.receiver_id) {
        approverId = paymentRow.receiver_id;
      }
      if (!approverId) throw { statusCode: 409, message: 'The payment recipient cannot approve refunds' };
      const refundId = uuidv4();
      const referenceId = generateReferenceId('REF');
      const amount = Math.round((params.amount ?? Number(paymentRow.amount)) * 100) / 100;
      const { data, error } = await supabase.rpc('request_refund', {
        p_refund_id: refundId,
        p_payment_id: params.paymentId,
        p_user_id: params.userId,
        p_approver_id: approverId,
        p_amount: amount,
        p_reason: params.reason,
        p_reference_id: referenceId,
      });
      if (error) throw { statusCode: 400, message: `Refund request failed: ${error.message}` };
      const refund = data as Refund;
      await notificationService.sendNotification({
        userId: approverId,
        title: 'Refund Approval Requested',
        message: `A customer requested a ₹${amount.toFixed(2)} refund for ${paymentRow.reference_id}.`,
        type: 'REFUND_REQUESTED',
        metadata: { refundId, referenceId, originalPaymentId: params.paymentId },
      });
      return { refund };
    }
    const payment = db.findPaymentById(params.paymentId);
    if (!payment) {
      throw { statusCode: 404, message: 'Original payment record not found' };
    }

    if (payment.sender_id !== params.userId) {
      throw { statusCode: 403, message: 'You are not authorized to request a refund for this payment' };
    }

    if (payment.status !== 'SUCCESS') {
      throw {
        statusCode: 400,
        message: `Refund cannot be requested for payment with status ${payment.status}. Only successful transactions are eligible.`,
      };
    }

    const approver = payment.receiver_id
      ? db.findUserById(payment.receiver_id)
      : payment.merchant_id
        ? db.findUserByMerchantId(payment.merchant_id)
        : undefined;
    if (!approver || (approver.role !== 'customer' && approver.role !== 'merchant')) {
      throw { statusCode: 409, message: 'The payment recipient does not have an account to approve refunds' };
    }

    const existingRefunds = db.getRefundsByOriginalPaymentId(params.paymentId);
    const reservedAmount = existingRefunds
      .filter((refund) => refund.status === 'SUCCESS' || refund.status === 'PENDING')
      .reduce((sum, refund) => sum + refund.amount, 0);
    const refundAmount = Math.round((params.amount ?? payment.amount) * 100) / 100;

    if (refundAmount <= 0) {
      throw { statusCode: 400, message: 'Refund amount must be greater than zero' };
    }

    const remainingRefundable = Math.max(
      0,
      Math.round((payment.amount - reservedAmount) * 100) / 100
    );
    if (remainingRefundable <= 0) {
      throw { statusCode: 400, message: 'This transaction has already been fully refunded or is awaiting approval' };
    }

    if (refundAmount > remainingRefundable) {
      throw {
        statusCode: 400,
        message: `Requested refund amount of ₹${refundAmount.toFixed(2)} exceeds eligible refundable balance of ₹${remainingRefundable.toFixed(2)}`,
      };
    }

    const referenceId = generateReferenceId('REF');
    const refundId = uuidv4();
    const refund: Refund = {
      refund_id: refundId,
      original_payment_id: params.paymentId,
      user_id: params.userId,
      approver_user_id: approver.user_id,
      merchant_id: payment.merchant_id ?? undefined,
      amount: refundAmount,
      payment_mode: payment.payment_mode,
      status: 'PENDING',
      reason: params.reason,
      reference_id: referenceId,
      created_at: new Date().toISOString(),
    };
    db.createRefund(refund);

    await notificationService.sendNotification({
      userId: approver.user_id,
      title: 'Refund Approval Requested',
      message: `${db.findUserById(params.userId)?.name ?? 'A customer'} requested a ₹${refundAmount.toFixed(2)} refund for ${payment.reference_id}. Review it in your refund inbox.`,
      type: 'REFUND_REQUESTED',
      metadata: { refundId, referenceId, originalPaymentId: payment.payment_id },
    });

    await notificationService.sendNotification({
      userId: params.userId,
      title: 'Refund Request Sent',
      message: `Your ₹${refundAmount.toFixed(2)} refund request for ${payment.reference_id} is waiting for approval from ${approver.name}.`,
      type: 'REFUND_REQUESTED',
      metadata: { refundId, referenceId, originalPaymentId: payment.payment_id },
    });

    return { refund };
  }

  public async getRefunds(userId?: string) {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      let query = supabase.from('refunds').select('*').order('created_at', { ascending: false });
      if (userId) query = query.or(`user_id.eq.${userId},approver_user_id.eq.${userId}`);
      const { data, error } = await query;
      if (error) throw { statusCode: 503, message: `Could not read refunds: ${error.message}` };
      return (data ?? []) as Refund[];
    }
    if (userId) {
      return db.getRefundsByUserId(userId);
    }
    return db.getAllRefunds();
  }

  public async getRefundInbox(userId: string) {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data: refunds, error } = await supabase
        .from('refunds')
        .select('*')
        .eq('approver_user_id', userId)
        .eq('status', 'PENDING')
        .order('created_at', { ascending: false });
      if (error) throw { statusCode: 503, message: `Could not read refund inbox: ${error.message}` };
      return (refunds ?? []) as Refund[];
    }
    return db.getPendingRefundsByApproverUserId(userId).map((refund) => {
      const payment = db.findPaymentById(refund.original_payment_id);
      return {
        ...refund,
        requester_name: db.findUserById(refund.user_id)?.name ?? 'Customer',
        payment_reference: payment?.reference_id ?? refund.original_payment_id,
        merchant_name: payment?.merchant_id
          ? db.findMerchantById(payment.merchant_id)?.name
          : undefined,
      };
    });
  }

  public async respondToRefund(
    refundId: string,
    approverUserId: string,
    decision: 'APPROVED' | 'REJECTED',
    responseReason?: string
  ): Promise<{ refund: Refund; transaction?: Transaction }> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data, error } = await supabase.rpc('approve_refund', {
        p_refund_id: refundId,
        p_approver_id: approverUserId,
        p_decision: decision,
        p_response_reason: responseReason?.trim() ?? null,
      });
      if (error) throw { statusCode: 400, message: `Refund processing failed: ${error.message}` };
      const refund = data as Refund;
      const { data: txnRows } = await supabase
        .from('transactions')
        .select('*')
        .eq('reference_id', refund.reference_id)
        .eq('type', 'REFUND')
        .limit(1);
      const transaction = txnRows?.[0] as Transaction | undefined;
      await notificationService.sendNotification({
        userId: refund.user_id,
        title: decision === 'APPROVED' ? 'Refund Approved' : 'Refund Request Declined',
        message: decision === 'APPROVED'
          ? `Your ₹${refund.amount.toFixed(2)} refund was approved and returned to the original payment source.`
          : `Your ₹${refund.amount.toFixed(2)} refund request was declined.`,
        type: 'REFUND_REQUESTED',
        metadata: { refundId, originalPaymentId: refund.original_payment_id },
      });
      return { refund, transaction };
    }

    const refund = db.findRefundById(refundId);
    if (!refund) {
      throw { statusCode: 404, message: 'Refund request not found' };
    }

    if (refund.approver_user_id !== approverUserId) {
      throw { statusCode: 403, message: 'You are not authorized to respond to this refund request' };
    }

    if (refund.status !== 'PENDING') {
      throw { statusCode: 409, message: 'This refund request has already been decided' };
    }

    const payment = db.findPaymentById(refund.original_payment_id);
    if (!payment || payment.status !== 'SUCCESS') {
      throw { statusCode: 409, message: 'The original payment is no longer eligible for refund' };
    }

    let transaction: Transaction | undefined;
    if (decision === 'APPROVED') {
      this.settleRefund(payment, refund);
      transaction = {
        transaction_id: uuidv4(),
        payment_id: refund.original_payment_id,
        user_id: refund.user_id,
        type: 'REFUND',
        amount: refund.amount,
        status: 'SUCCESS',
        reference_id: refund.reference_id,
        created_at: new Date().toISOString(),
      };
      db.createTransaction(transaction);
    }

    const updatedRefund = db.updateRefund(refundId, {
      status: decision === 'APPROVED' ? 'SUCCESS' : 'REJECTED',
      response_reason: responseReason?.trim() || undefined,
      resolved_at: new Date().toISOString(),
    });
    const payer = db.findUserById(refund.user_id);
    const approver = db.findUserById(approverUserId);

    await notificationService.sendNotification({
      userId: refund.user_id,
      title: decision === 'APPROVED' ? 'Refund Approved' : 'Refund Request Declined',
      message:
        decision === 'APPROVED'
          ? `Your ₹${refund.amount.toFixed(2)} refund for ${payment.reference_id} was approved by ${approver?.name ?? 'the recipient'} and returned to your original payment source.`
          : `Your ₹${refund.amount.toFixed(2)} refund for ${payment.reference_id} was declined by ${approver?.name ?? 'the recipient'}.${responseReason ? ` Reason: ${responseReason}` : ''}`,
      type: decision === 'APPROVED' ? 'REFUND_SUCCESS' : 'REFUND_REJECTED',
      metadata: { refundId, referenceId: refund.reference_id, originalPaymentId: payment.payment_id },
    });

    if (decision === 'APPROVED' && approver) {
      await notificationService.sendNotification({
        userId: approverUserId,
        title: 'Refund Approved',
        message: `₹${refund.amount.toFixed(2)} was returned to ${payer?.name ?? 'the customer'} for ${payment.reference_id}.`,
        type: 'REFUND_SUCCESS',
        metadata: { refundId, referenceId: refund.reference_id, originalPaymentId: payment.payment_id },
      });
    }

    return { refund: updatedRefund, transaction };
  }

  public async getRefundById(refundId: string, requestingUserId: string, isAdmin = false) {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data: refund, error } = await supabase
        .from('refunds')
        .select('*')
        .eq('refund_id', refundId)
        .maybeSingle();
      if (error) throw { statusCode: 503, message: `Could not read refund: ${error.message}` };
      if (!refund) throw { statusCode: 404, message: 'Refund record not found' };
      if (!isAdmin && refund.user_id !== requestingUserId && refund.approver_user_id !== requestingUserId) {
        throw { statusCode: 403, message: 'Unauthorized: You cannot access this refund record' };
      }
      const { data: originalPayment } = await supabase
        .from('payments')
        .select('*')
        .eq('payment_id', refund.original_payment_id)
        .maybeSingle();
      return { refund: refund as Refund, originalPayment: originalPayment as Payment | null };
    }
    const refund = db.findRefundById(refundId);
    if (!refund) {
      throw { statusCode: 404, message: 'Refund record not found' };
    }

    if (
      !isAdmin &&
      refund.user_id !== requestingUserId &&
      refund.approver_user_id !== requestingUserId
    ) {
      throw { statusCode: 403, message: 'Unauthorized: You cannot access this refund record' };
    }

    const originalPayment = db.findPaymentById(refund.original_payment_id);
    return { refund, originalPayment };
  }

  private settleRefund(payment: Payment, refund: Refund): void {
    if (payment.merchant_id) {
      const merchant = db.findMerchantById(payment.merchant_id);
      if (!merchant || merchant.balance < refund.amount) {
        throw { statusCode: 409, message: 'Merchant account has insufficient funds to approve this refund' };
      }

      if (payment.payment_mode === 'WALLET') {
        db.updateMerchantBalance(payment.merchant_id, -refund.amount);
        db.updateWalletBalance(refund.user_id, refund.amount);
      } else {
        const sourceAccount = this.findFundingAccount(refund.user_id, payment.sender_bank_code);
        if (!sourceAccount) {
          throw { statusCode: 409, message: 'Original funding account is unavailable for this refund' };
        }
        db.updateMerchantBalance(payment.merchant_id, -refund.amount);
        db.updateBankAccountBalance(sourceAccount.account_id, refund.amount);
      }
      return;
    }

    const recipientId = payment.receiver_id;
    if (!recipientId) {
      throw { statusCode: 409, message: 'Payment recipient account is unavailable for this refund' };
    }

    if (payment.payment_mode === 'WALLET') {
      const recipientWallet = db.getWalletByUserId(recipientId);
      if (!recipientWallet || recipientWallet.balance < refund.amount) {
        throw { statusCode: 409, message: 'Recipient wallet has insufficient funds to approve this refund' };
      }
      db.updateWalletBalance(recipientId, -refund.amount);
      db.updateWalletBalance(refund.user_id, refund.amount);
      return;
    }

    const recipientAccount = this.findFundingAccount(recipientId, payment.receiver_bank_code);
    const senderAccount = this.findFundingAccount(refund.user_id, payment.sender_bank_code);
    if (recipientAccount && senderAccount) {
      if (recipientAccount.balance < refund.amount) {
        throw { statusCode: 409, message: 'Recipient bank account has insufficient funds to approve this refund' };
      }
      db.updateBankAccountBalance(recipientAccount.account_id, -refund.amount);
      db.updateBankAccountBalance(senderAccount.account_id, refund.amount);
      return;
    }

    const recipientWallet = db.getWalletByUserId(recipientId);
    const senderWallet = db.getWalletByUserId(refund.user_id);
    if (!recipientWallet || !senderWallet || recipientWallet.balance < refund.amount) {
      throw { statusCode: 409, message: 'Recipient account has insufficient funds to approve this refund' };
    }
    db.updateWalletBalance(recipientId, -refund.amount);
    db.updateWalletBalance(refund.user_id, refund.amount);
  }

  private findFundingAccount(userId: string, bankCode?: string | null): BankAccount | undefined {
    return (
      db.getBankAccountsByUserId(userId).find((account) => account.bank_code === bankCode) ??
      db.getPrimaryBankAccount(userId)
    );
  }
}

export const refundService = new RefundService();
