import { v4 as uuidv4 } from 'uuid';
import { db, supabase } from '../config/database.js';
import { config } from '../config/env.js';
import { Wallet, Transaction, Payment } from '../types/models.js';
import { generateReferenceId } from '../utils/idGenerator.js';
import { notificationService } from './notification.service.js';

export class WalletService {
  public async getWallet(userId: string): Promise<Wallet> {
    if (config.nodeEnv !== 'test') {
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
      if (!data) throw { statusCode: 404, message: 'Wallet not found for this account' };
      return { ...data, balance: Number(data.balance) } as Wallet;
    }

    const wallet = db.getWalletByUserId(userId);
    if (!wallet) {
      throw { statusCode: 404, message: 'Wallet not found for this account' };
    }
    return wallet;
  }

  public async topUpWallet(
    userId: string,
    amount: number,
    idempotencyKey?: string
  ): Promise<{ wallet: Wallet; transaction: Transaction }> {
    if (amount <= 0) {
      throw { statusCode: 400, message: 'Top-up amount must be greater than zero' };
    }

    if (amount > 50000) {
      throw { statusCode: 400, message: 'Maximum top-up per transaction is ₹50,000' };
    }

    const referenceId = generateReferenceId('TXN');
    const paymentId = uuidv4();
    let wallet: Wallet;
    let persistedPayment: Payment | undefined;
    let persistedTransaction: Transaction | undefined;

    if (config.nodeEnv !== 'test') {
      if (!supabase) {
        throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      }

      const { data, error } = await supabase.rpc('process_wallet_topup', {
        p_payment_id: paymentId,
        p_user_id: userId,
        p_amount: amount,
        p_reference_id: referenceId,
        p_idempotency_key: idempotencyKey ?? null,
      });
      if (error) {
        throw { statusCode: 503, message: `Persistent wallet top-up failed: ${error.message}` };
      }

      const result = data as {
        payment?: Payment;
        wallet_balance?: number | string;
        transaction?: Transaction;
      } | null;
      if (!result?.payment || result.wallet_balance === undefined || !result.transaction) {
        throw { statusCode: 503, message: 'Supabase returned an invalid wallet top-up result' };
      }

      persistedPayment = result.payment;
      persistedTransaction = result.transaction;
      wallet = {
        wallet_id: uuidv4(),
        user_id: userId,
        balance: Number(result.wallet_balance),
        currency: 'INR',
        daily_limit: config.maxDailyTransactionLimit,
        status: 'active',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
    } else {
      wallet = db.updateWalletBalance(userId, amount);
    }

    const payment = persistedPayment ?? db.createPayment({
      payment_id: paymentId,
      sender_id: userId,
      receiver_id: userId,
      amount,
      payment_mode: 'WALLET',
      status: 'SUCCESS',
      reference_id: referenceId,
      created_at: new Date().toISOString(),
    });

    const txn: Transaction = persistedTransaction ?? {
      transaction_id: uuidv4(),
      payment_id: payment.payment_id,
      user_id: userId,
      type: 'CREDIT',
      amount,
      status: 'SUCCESS',
      reference_id: referenceId,
      created_at: new Date().toISOString(),
    };

    if (config.nodeEnv === 'test') db.createTransaction(txn);

    await notificationService.sendNotification({
      userId,
      title: 'Wallet Top-Up Successful',
      message: `Your wallet has been credited with ₹${amount.toFixed(2)}. New balance: ₹${wallet.balance.toFixed(2)}.`,
      type: 'PAYMENT_RECEIVED',
      metadata: { transactionId: txn.transaction_id, referenceId },
    });

    return { wallet, transaction: txn };
  }

  public async getWalletTransactions(userId: string): Promise<Transaction[]> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) {
        throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      }

      const { data, error } = await supabase
        .from('transactions')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });
      if (error) {
        throw { statusCode: 503, message: `Could not read transactions from Supabase: ${error.message}` };
      }
      return (data ?? []).map((transaction) => ({
        ...transaction,
        amount: Number(transaction.amount),
      })) as Transaction[];
    }

    return db.getTransactionsByUserId(userId);
  }
}

export const walletService = new WalletService();
