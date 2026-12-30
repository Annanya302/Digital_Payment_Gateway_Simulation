import { v4 as uuidv4 } from 'uuid';
import { db, supabase } from '../config/database.js';
import { config } from '../config/env.js';
import { User, Wallet, SafeUser, BankCode, BankAccount } from '../types/models.js';
import { hashPassword, comparePassword, hashPin, comparePin } from '../utils/password.js';
import { generateToken } from '../utils/jwt.js';
import { notificationService } from './notification.service.js';
import { bankService } from './bank.service.js';
import { auditService } from './audit.service.js';
import { walletService } from './wallet.service.js';

export class AuthService {
  public async register(data: {
    name: string;
    email: string;
    mobile: string;
    password: string;
    pin: string;
    bankCode?: BankCode;
  }): Promise<{ user: SafeUser; token: string; wallet?: Wallet; bankAccount?: BankAccount }> {
    // 1. Hash credentials
    const password_hash = await hashPassword(data.password);
    const pin_hash = await hashPin(data.pin);
    const userId = uuidv4();
    const selectedBankCode = data.bankCode || 'SBI';
    let newUser: User;
    let wallet: Wallet;
    let bankAccount: BankAccount;

    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data: rpcData, error } = await supabase.rpc('register_customer', {
        p_user_id: userId,
        p_name: data.name.trim(),
        p_email: data.email.toLowerCase().trim(),
        p_mobile: data.mobile.trim(),
        p_password_hash: password_hash,
        p_pin_hash: pin_hash,
        p_bank_code: selectedBankCode,
      });
      if (error) {
        const statusCode = /already registered|already exists/i.test(error.message) ? 409 : 503;
        throw { statusCode, message: `Persistent registration failed: ${error.message}` };
      }
      const result = rpcData as { user: User; wallet: Wallet; bank_account: BankAccount };
      newUser = result.user;
      wallet = result.wallet;
      bankAccount = result.bank_account;
    } else {
      const existingEmail = db.findUserByEmail(data.email);
      if (existingEmail) throw { statusCode: 409, message: 'Email is already registered' };
      const existingMobile = db.findUserByMobile(data.mobile);
      if (existingMobile) throw { statusCode: 409, message: 'Mobile number is already registered' };
      newUser = {
        user_id: userId,
        name: data.name.trim(),
        email: data.email.toLowerCase().trim(),
        mobile: data.mobile.trim(),
        password_hash,
        pin_hash,
        role: 'customer',
        status: 'active',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      db.createUser(newUser);
      wallet = {
        wallet_id: uuidv4(),
        user_id: userId,
        balance: 0,
        currency: 'INR',
        daily_limit: config.maxDailyTransactionLimit,
        status: 'active',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      db.createWallet(wallet);
      bankAccount = await bankService.linkBankAccount({
        userId,
        bankCode: selectedBankCode,
        accountType: 'SAVINGS',
        initialBalance: 0,
      });
    }

    // 7. Welcome notification
    await notificationService.sendNotification({
      userId,
      title: 'Welcome to PaySim',
      message: `Account created successfully with ₹0.00 initial balance. Your simulated bank account at ${bankAccount.bank_name} (${bankAccount.account_number}) is ready.`,
      type: 'SYSTEM',
    });

    auditService.log({
      eventType: 'AUTH_REGISTER',
      actorId: newUser.user_id,
      actorName: newUser.name,
      actorRole: newUser.role,
      targetResource: `USER:${newUser.user_id}`,
      action: 'USER_REGISTERED',
      details: { email: newUser.email, bankCode: selectedBankCode, balance: 0.0 },
    });

    // 8. Generate JWT token
    const token = generateToken({
      userId: newUser.user_id,
      email: newUser.email,
      role: newUser.role,
      name: newUser.name,
    });

    const { password_hash: _, pin_hash: __, ...safeUser } = newUser;
    return { user: safeUser, token, wallet, bankAccount };
  }

  public async login(data: {
    email: string;
    password: string;
  }): Promise<{ user: SafeUser; token: string; wallet?: Wallet; bankAccount?: BankAccount }> {
    let user: User | null;
    if (config.nodeEnv === 'test') {
      user = db.findUserByEmail(data.email) ?? null;
    } else {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data: rows, error } = await supabase
        .from('users')
        .select('*')
        .ilike('email', data.email.toLowerCase().trim())
        .limit(1);
      if (error) throw { statusCode: 503, message: `Could not authenticate from Supabase: ${error.message}` };
      user = (rows?.[0] as User | undefined) ?? null;
    }
    if (!user) {
      throw { statusCode: 401, message: 'Invalid email or password' };
    }

    if (user.status !== 'active') {
      throw { statusCode: 403, message: `Account is ${user.status}. Please contact administrator.` };
    }

    const isPasswordValid = await comparePassword(data.password, user.password_hash);
    if (!isPasswordValid) {
      throw { statusCode: 401, message: 'Invalid email or password' };
    }

    const token = generateToken({
      userId: user.user_id,
      email: user.email,
      role: user.role,
      name: user.name,
    });

    // Merchant and admin accounts do not have customer wallets or bank accounts.
    const wallet = user.role === 'customer' ? await walletService.getWallet(user.user_id) : undefined;
    let bankAccount: BankAccount | undefined;
    if (user.role === 'customer') {
      if (config.nodeEnv === 'test') {
        bankAccount = db.getPrimaryBankAccount(user.user_id);
      } else if (supabase) {
        const { data: accounts } = await supabase
          .from('bank_accounts')
          .select('*')
          .eq('user_id', user.user_id)
          .order('is_primary', { ascending: false })
          .limit(1);
        bankAccount = (accounts?.[0] as BankAccount | undefined);
      }
    }
    const { password_hash: _, pin_hash: __, ...safeUser } = user;

    auditService.log({
      eventType: 'AUTH_LOGIN',
      actorId: user.user_id,
      actorName: user.name,
      actorRole: user.role,
      targetResource: `USER:${user.user_id}`,
      action: 'USER_LOGIN',
      details: { email: user.email, role: user.role },
    });

    return { user: safeUser, token, wallet, bankAccount };
  }

  public async getProfile(userId: string): Promise<{
    user: SafeUser;
    wallet?: Wallet;
    bankAccount?: BankAccount;
    bankAccounts: BankAccount[];
  }> {
    let user: User | null;
    if (config.nodeEnv === 'test') {
      user = db.findUserById(userId) ?? null;
    } else if (supabase) {
      const { data, error } = await supabase.from('users').select('*').eq('user_id', userId).maybeSingle();
      if (error) throw { statusCode: 503, message: `Could not read profile: ${error.message}` };
      user = (data as User | null) ?? null;
    } else {
      throw { statusCode: 503, message: 'Supabase service database is unavailable' };
    }
    if (!user) {
      throw { statusCode: 404, message: 'User not found' };
    }

    const wallet = user.role === 'customer' ? await walletService.getWallet(userId) : undefined;
    let bankAccounts: BankAccount[] = [];
    if (user.role === 'customer') {
      if (config.nodeEnv === 'test') {
        bankAccounts = db.getBankAccountsByUserId(userId);
      } else if (supabase) {
        const { data, error } = await supabase
          .from('bank_accounts')
          .select('*')
          .eq('user_id', userId)
          .order('is_primary', { ascending: false });
        if (error) throw { statusCode: 503, message: `Could not read bank accounts: ${error.message}` };
        bankAccounts = (data ?? []) as BankAccount[];
      }
    }
    const bankAccount = bankAccounts.find((a) => a.is_primary) || bankAccounts[0];
    const { password_hash: _, pin_hash: __, ...safeUser } = user;

    return { user: safeUser, wallet, bankAccount, bankAccounts };
  }

  public async changePin(userId: string, currentPin: string, newPin: string): Promise<boolean> {
    let user: User | null;
    if (config.nodeEnv === 'test') {
      user = db.findUserById(userId) ?? null;
    } else if (supabase) {
      const { data, error } = await supabase.from('users').select('*').eq('user_id', userId).maybeSingle();
      if (error) throw { statusCode: 503, message: `Could not read user: ${error.message}` };
      user = (data as User | null) ?? null;
    } else {
      throw { statusCode: 503, message: 'Supabase service database is unavailable' };
    }
    if (!user) {
      throw { statusCode: 404, message: 'User not found' };
    }

    const isPinValid = await comparePin(currentPin, user.pin_hash);
    if (!isPinValid) {
      throw { statusCode: 400, message: 'Current PIN is incorrect' };
    }

    user.pin_hash = await hashPin(newPin);
    user.updated_at = new Date().toISOString();
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { error } = await supabase
        .from('users')
        .update({ pin_hash: user.pin_hash, updated_at: user.updated_at })
        .eq('user_id', userId);
      if (error) throw { statusCode: 503, message: `Could not update PIN: ${error.message}` };
    }

    await notificationService.sendNotification({
      userId,
      title: 'Security Alert: PIN Changed',
      message: 'Your simulated transaction PIN was updated successfully.',
      type: 'SYSTEM',
    });

    auditService.log({
      eventType: 'PIN_CHANGED',
      actorId: user.user_id,
      actorName: user.name,
      actorRole: user.role,
      targetResource: `USER:${user.user_id}`,
      action: 'CHANGE_PIN',
      details: { timestamp: new Date().toISOString() },
    });

    return true;
  }
}

export const authService = new AuthService();
