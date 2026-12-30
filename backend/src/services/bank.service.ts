import { v4 as uuidv4 } from 'uuid';
import { db, supabase } from '../config/database.js';
import { config } from '../config/env.js';
import { Bank, BankAccount, BankCode, BankHealthStatus, Transaction, UserRole } from '../types/models.js';
import { generateReferenceId } from '../utils/idGenerator.js';
import { comparePin } from '../utils/password.js';
import { notificationService } from './notification.service.js';
import { socketService } from './socket.service.js';
import { auditService } from './audit.service.js';

export class BankService {
  public async getAllBanks(): Promise<Bank[]> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data, error } = await supabase.from('banks').select('*').order('name');
      if (error) throw { statusCode: 503, message: `Could not read banks: ${error.message}` };
      return (data ?? []) as Bank[];
    }
    return db.getAllBanks();
  }

  public getBankByCode(code: string): Bank {
    const bank = db.findBankByCode(code);
    if (!bank) {
      throw { statusCode: 404, message: `Bank with code ${code} not found` };
    }
    return bank;
  }

  public async getUserBankAccounts(userId: string): Promise<BankAccount[]> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data, error } = await supabase
        .from('bank_accounts')
        .select('*')
        .eq('user_id', userId)
        .order('is_primary', { ascending: false });
      if (error) throw { statusCode: 503, message: `Could not read bank accounts: ${error.message}` };
      return (data ?? []) as BankAccount[];
    }
    return db.getBankAccountsByUserId(userId);
  }

  public getPrimaryAccount(userId: string): BankAccount | undefined {
    return db.getPrimaryBankAccount(userId);
  }

  public async linkBankAccount(params: {
    userId: string;
    bankCode: BankCode;
    accountType?: 'SAVINGS' | 'CURRENT';
    initialBalance?: number;
  }): Promise<BankAccount> {
    let user: { user_id: string; name: string; role: UserRole } | undefined;
    let bank: Bank | undefined;
    if (config.nodeEnv === 'test') {
      user = db.findUserById(params.userId);
      bank = db.findBankByCode(params.bankCode);
    } else {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const [{ data: userRow, error: userError }, { data: bankRow, error: bankError }] = await Promise.all([
        supabase.from('users').select('user_id,name,role').eq('user_id', params.userId).maybeSingle(),
        supabase.from('banks').select('*').eq('code', params.bankCode).maybeSingle(),
      ]);
      if (userError || !userRow) throw { statusCode: userError ? 503 : 404, message: userError?.message ?? 'User not found' };
      if (bankError || !bankRow) throw { statusCode: bankError ? 503 : 404, message: bankError?.message ?? `Invalid bank code ${params.bankCode}` };
      user = userRow as { user_id: string; name: string; role: UserRole };
      bank = bankRow as Bank;
    }
    if (!user) {
      throw { statusCode: 404, message: 'User not found' };
    }
    if (!bank) {
      throw { statusCode: 404, message: `Invalid bank code ${params.bankCode}` };
    }

    let isFirstAccount = true;
    if (config.nodeEnv === 'test') {
      isFirstAccount = db.getBankAccountsByUserId(params.userId).length === 0;
    } else if (supabase) {
      const { count } = await supabase
        .from('bank_accounts')
        .select('account_id', { count: 'exact', head: true })
        .eq('user_id', params.userId);
      isFirstAccount = count === 0;
    }

    // Generate unique account number: e.g. HDFC8392019482
    const randomDigits = Math.floor(10000000 + Math.random() * 90000000).toString();
    const accountNumber = `${bank.code}${randomDigits}`;
    const ifscCode = `${bank.ifsc_prefix}${Math.floor(1000 + Math.random() * 9000)}`;

    const newAccount: BankAccount = {
      account_id: uuidv4(),
      user_id: user.user_id,
      bank_id: bank.bank_id,
      bank_name: bank.name,
      bank_code: bank.code,
      account_number: accountNumber,
      ifsc_code: ifscCode,
      account_type: params.accountType || 'SAVINGS',
      balance: params.initialBalance !== undefined ? params.initialBalance : 0.0,
      is_primary: isFirstAccount,
      verification_status: 'VERIFIED',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    if (config.nodeEnv === 'test') {
      db.createBankAccount(newAccount);
    } else if (supabase) {
      const { error } = await supabase.from('bank_accounts').insert({
        account_id: newAccount.account_id,
        user_id: newAccount.user_id,
        bank_id: newAccount.bank_id,
        bank_name: newAccount.bank_name,
        bank_code: newAccount.bank_code,
        account_number: newAccount.account_number,
        ifsc_code: newAccount.ifsc_code,
        account_type: newAccount.account_type,
        balance: newAccount.balance,
        is_primary: newAccount.is_primary,
        verification_status: newAccount.verification_status,
      });
      if (error) throw { statusCode: 503, message: `Could not persist bank account: ${error.message}` };
    }

    await notificationService.sendNotification({
      userId: user.user_id,
      title: 'Simulated Bank Account Linked',
      message: `Your ${bank.name} account (${accountNumber}) has been verified and linked successfully.`,
      type: 'BANK_LINKED',
      metadata: { accountId: newAccount.account_id, accountNumber, ifscCode },
    });

    auditService.log({
      eventType: 'BANK_ACCOUNT_CREATED',
      actorId: user.user_id,
      actorName: user.name,
      actorRole: user.role,
      targetResource: `BANK_ACCOUNT:${newAccount.account_id}`,
      action: 'LINK_BANK_ACCOUNT',
      details: { bankCode: bank.code, accountNumber, verified: true },
    });

    // Real-time notification
    socketService.emitToUser(user.user_id, 'bank_account_linked', newAccount);

    return newAccount;
  }

  public async setPrimaryAccount(userId: string, accountId: string): Promise<BankAccount> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data: target, error: targetError } = await supabase
        .from('bank_accounts')
        .select('*')
        .eq('account_id', accountId)
        .eq('user_id', userId)
        .maybeSingle();
      if (targetError) throw { statusCode: 503, message: `Could not read bank account: ${targetError.message}` };
      if (!target) throw { statusCode: 404, message: 'Bank account not found' };
      await supabase.from('bank_accounts').update({ is_primary: false }).eq('user_id', userId);
      const { data: updated, error } = await supabase
        .from('bank_accounts')
        .update({ is_primary: true, updated_at: new Date().toISOString() })
        .eq('account_id', accountId)
        .eq('user_id', userId)
        .select('*')
        .single();
      if (error) throw { statusCode: 503, message: `Could not set primary account: ${error.message}` };
      return updated as BankAccount;
    }
    const accounts = db.getBankAccountsByUserId(userId);
    const target = accounts.find((a) => a.account_id === accountId);
    if (!target) {
      throw { statusCode: 404, message: 'Bank account not found' };
    }

    accounts.forEach((a) => {
      a.is_primary = a.account_id === accountId;
      a.updated_at = new Date().toISOString();
    });

    return target;
  }

  public async topUpBankAccount(params: {
    userId: string;
    accountId: string;
    amount: number;
  }): Promise<{ account: BankAccount; transaction: Transaction }> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const referenceId = generateReferenceId('TXN');
      const paymentId = uuidv4();
      const { data, error } = await supabase.rpc('process_bank_topup', {
        p_payment_id: paymentId,
        p_user_id: params.userId,
        p_account_id: params.accountId,
        p_amount: params.amount,
        p_reference_id: referenceId,
        p_idempotency_key: null,
      });
      if (error) throw { statusCode: 503, message: `Persistent bank top-up failed: ${error.message}` };
      const result = data as { account: BankAccount; transaction: Transaction };
      if (!result?.account || !result?.transaction) {
        throw { statusCode: 503, message: 'Supabase returned an invalid bank top-up result' };
      }
      await notificationService.sendNotification({
        userId: params.userId,
        title: 'Bank Account Credited',
        message: `₹${params.amount.toFixed(2)} deposited into ${result.account.bank_name}.`,
        type: 'PAYMENT_RECEIVED',
        metadata: { accountId: params.accountId, referenceId },
      });
      return { account: result.account, transaction: result.transaction };
    }

    if (params.amount <= 0) {
      throw { statusCode: 400, message: 'Top-up amount must be greater than zero' };
    }

    if (params.amount > 50000) {
      throw { statusCode: 400, message: 'Maximum demo top-up is ₹50,000 per transaction' };
    }

    const account = db.bankAccounts.get(params.accountId);
    if (!account || account.user_id !== params.userId) {
      throw { statusCode: 404, message: 'Bank account not found' };
    }

    const updatedAccount = db.updateBankAccountBalance(account.account_id, params.amount);
    const referenceId = generateReferenceId('TXN');

    const payment = db.createPayment({
      payment_id: uuidv4(),
      sender_id: params.userId,
      receiver_id: params.userId,
      amount: params.amount,
      payment_mode: 'NET_BANKING',
      status: 'SUCCESS',
      reference_id: referenceId,
      sender_bank_code: account.bank_code,
      receiver_bank_code: account.bank_code,
      created_at: new Date().toISOString(),
    });

    const txn: Transaction = {
      transaction_id: uuidv4(),
      payment_id: payment.payment_id,
      user_id: params.userId,
      type: 'CREDIT',
      amount: params.amount,
      status: 'SUCCESS',
      reference_id: referenceId,
      created_at: new Date().toISOString(),
    };

    db.createTransaction(txn);

    await notificationService.sendNotification({
      userId: params.userId,
      title: 'Bank Account Credited',
      message: `₹${params.amount.toFixed(2)} deposited into ${account.bank_name} (${account.account_number}). New Balance: ₹${updatedAccount.balance.toFixed(2)}`,
      type: 'PAYMENT_RECEIVED',
      metadata: { accountId: account.account_id, referenceId },
    });

    socketService.emitToUser(params.userId, 'balance_updated', {
      userId: params.userId,
      accountId: account.account_id,
      bankBalance: updatedAccount.balance,
      timestamp: new Date().toISOString(),
    });

    return { account: updatedAccount, transaction: txn };
  }

  public updateBankHealth(code: string, status: BankHealthStatus, adminUser: { id: string; name: string }): Bank {
    const bank = db.updateBankHealth(code, status);

    auditService.log({
      eventType: 'BANK_HEALTH_TOGGLED',
      actorId: adminUser.id,
      actorName: adminUser.name,
      actorRole: 'admin',
      targetResource: `BANK:${code}`,
      action: 'UPDATE_HEALTH_STATUS',
      details: { bankCode: code, newStatus: status },
    });

    socketService.broadcast('bank_health_updated', {
      bankCode: bank.code,
      healthStatus: bank.health_status,
      timestamp: new Date().toISOString(),
    });

    return bank;
  }

  public async checkBalance(params: {
    userId: string;
    accountId: string;
    pin: string;
  }): Promise<{ balance: number; verified: boolean; bankName: string; accountNumber: string }> {
    const user = db.findUserById(params.userId);
    if (!user) {
      throw { statusCode: 404, message: 'User not found' };
    }

    const isPinValid = await comparePin(params.pin, user.pin_hash);
    if (!isPinValid) {
      auditService.log({
        eventType: 'AUTH_LOGIN',
        actorId: user.user_id,
        actorName: user.name,
        actorRole: user.role,
        targetResource: `BANK_ACCOUNT:${params.accountId}`,
        action: 'CHECK_BALANCE_FAILED_PIN',
        details: { reason: 'Incorrect 4-digit PIN' },
      });
      throw { statusCode: 401, message: 'Incorrect PIN entered. Please try again.' };
    }

    const accounts = db.getBankAccountsByUserId(params.userId);
    const account = accounts.find((a) => a.account_id === params.accountId);
    if (!account) {
      throw { statusCode: 404, message: 'Bank account not found' };
    }

    auditService.log({
      eventType: 'AUTH_LOGIN',
      actorId: user.user_id,
      actorName: user.name,
      actorRole: user.role,
      targetResource: `BANK_ACCOUNT:${params.accountId}`,
      action: 'CHECK_BALANCE_VERIFIED',
      details: { bankCode: account.bank_code, accountNumber: account.account_number },
    });

    return {
      balance: account.balance,
      verified: true,
      bankName: account.bank_name,
      accountNumber: account.account_number,
    };
  }
}

export const bankService = new BankService();
