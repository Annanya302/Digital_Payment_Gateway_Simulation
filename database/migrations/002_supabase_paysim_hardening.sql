-- Incremental Supabase/PostgreSQL hardening for PaySim.

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS source_type VARCHAR(20),
  ADD COLUMN IF NOT EXISTS source_id UUID,
  ADD COLUMN IF NOT EXISTS lifecycle_status VARCHAR(30) DEFAULT 'INITIATED',
  ADD COLUMN IF NOT EXISTS refund_status VARCHAR(20) DEFAULT 'NOT_REFUNDABLE',
  ADD COLUMN IF NOT EXISTS reversal_id UUID,
  ADD COLUMN IF NOT EXISTS rollback_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS simulated_credit_cards (
  card_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  bank_id VARCHAR(50) NOT NULL REFERENCES banks(bank_id),
  synthetic_token VARCHAR(64) NOT NULL UNIQUE,
  masked_number VARCHAR(25) NOT NULL,
  last_four VARCHAR(4) NOT NULL,
  cardholder_name VARCHAR(100) NOT NULL,
  network VARCHAR(20) NOT NULL CHECK (network IN ('VISA', 'MASTERCARD', 'RUPAY')),
  expiry_month INTEGER NOT NULL CHECK (expiry_month BETWEEN 1 AND 12),
  expiry_year INTEGER NOT NULL,
  credit_limit NUMERIC(14,2) NOT NULL CHECK (credit_limit >= 0),
  outstanding_balance NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (outstanding_balance >= 0),
  card_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (card_status IN ('ACTIVE', 'BLOCKED', 'EXPIRED')),
  billing_cycle VARCHAR(20),
  statement_date DATE,
  payment_due_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (outstanding_balance <= credit_limit)
);

CREATE INDEX IF NOT EXISTS idx_credit_cards_user ON simulated_credit_cards(user_id);
CREATE INDEX IF NOT EXISTS idx_credit_cards_status ON simulated_credit_cards(card_status);

CREATE TABLE IF NOT EXISTS ledger_accounts (
  ledger_account_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_type VARCHAR(30) NOT NULL CHECK (account_type IN (
    'CUSTOMER_WALLET','CUSTOMER_BANK','MERCHANT_BALANCE','CARD_RECEIVABLE',
    'SETTLEMENT_CLEARING','ESCROW','SIMULATION_FUNDING','CARD_ISSUER'
  )),
  owner_id UUID,
  external_ref VARCHAR(100),
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(account_type, external_ref)
);

CREATE TABLE IF NOT EXISTS ledger_postings (
  posting_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  reference_type VARCHAR(30) NOT NULL,
  reference_id UUID,
  reference_value VARCHAR(100),
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  entry_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  posting_id UUID NOT NULL REFERENCES ledger_postings(posting_id),
  ledger_account_id UUID NOT NULL REFERENCES ledger_accounts(ledger_account_id),
  direction VARCHAR(6) NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  entry_type VARCHAR(30) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_posting ON ledger_entries(posting_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_account ON ledger_entries(ledger_account_id);

CREATE OR REPLACE FUNCTION reject_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Ledger history is immutable; post a compensating entry instead';
END;
$$;

DROP TRIGGER IF EXISTS ledger_entries_immutable ON ledger_entries;
CREATE TRIGGER ledger_entries_immutable
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();

DROP TRIGGER IF EXISTS ledger_postings_immutable ON ledger_postings;
CREATE TRIGGER ledger_postings_immutable
  BEFORE UPDATE OR DELETE ON ledger_postings
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();

CREATE OR REPLACE FUNCTION ledger_post_balanced(p_posting_id UUID)
RETURNS BOOLEAN LANGUAGE SQL STABLE AS $$
  SELECT COUNT(*) >= 2
    AND COALESCE(SUM(amount) FILTER (WHERE direction='DEBIT'), 0) > 0
    AND COALESCE(SUM(amount) FILTER (WHERE direction='DEBIT'), 0)
      = COALESCE(SUM(amount) FILTER (WHERE direction='CREDIT'), 0)
  FROM ledger_entries
  WHERE posting_id=p_posting_id;
$$;

DROP FUNCTION IF EXISTS process_wallet_transfer(UUID, UUID, UUID, NUMERIC, TEXT, TEXT);

CREATE OR REPLACE FUNCTION process_wallet_transfer(
  p_payment_id UUID,
  p_sender_id UUID,
  p_receiver_id UUID,
  p_amount NUMERIC,
  p_reference_id TEXT,
  p_idempotency_key TEXT,
  p_sender_bank_code TEXT,
  p_receiver_bank_code TEXT,
  p_transfer_type TEXT,
  p_pipeline_stages JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sender wallets%ROWTYPE;
  v_receiver wallets%ROWTYPE;
  v_payment payments%ROWTYPE;
  v_posting UUID;
  v_inserted INTEGER;
BEGIN
  IF p_amount <= 0 THEN RAISE EXCEPTION 'Amount must be positive'; END IF;
  IF p_amount <> ROUND(p_amount, 2) THEN RAISE EXCEPTION 'Amount may have at most two decimal places'; END IF;
  IF p_sender_id = p_receiver_id THEN RAISE EXCEPTION 'Self transfers are not allowed'; END IF;

  INSERT INTO payments(
    payment_id, sender_id, receiver_id, amount, payment_mode, status,
    idempotency_key, reference_id, simulated_outcome, sender_bank_code,
    receiver_bank_code, transfer_type, pipeline_stages, source_type,
    lifecycle_status, refund_status
  ) VALUES (
    p_payment_id, p_sender_id, p_receiver_id, p_amount, 'WALLET', 'PENDING',
    p_idempotency_key, p_reference_id, 'APPROVED', p_sender_bank_code,
    p_receiver_bank_code, p_transfer_type, COALESCE(p_pipeline_stages, '[]'::jsonb),
    'WALLET', 'PROCESSING', 'NOT_REFUNDABLE'
  )
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted = 0 THEN
    SELECT * INTO v_payment FROM payments WHERE idempotency_key=p_idempotency_key;
    IF v_payment.payment_id IS NULL THEN
      RAISE EXCEPTION 'Payment idempotency conflict; retry using the existing request key';
    END IF;
    IF v_payment.sender_id <> p_sender_id OR v_payment.receiver_id <> p_receiver_id
       OR v_payment.amount <> p_amount OR v_payment.payment_mode <> 'WALLET' THEN
      RAISE EXCEPTION 'Idempotency key was already used for a different payment';
    END IF;
    SELECT * INTO v_sender FROM wallets WHERE user_id=v_payment.sender_id;
    SELECT * INTO v_receiver FROM wallets WHERE user_id=v_payment.receiver_id;
    RETURN jsonb_build_object(
      'payment', to_jsonb(v_payment),
      'sender_balance', v_sender.balance,
      'receiver_balance', v_receiver.balance,
      'replayed', true
    );
  END IF;

  PERFORM 1 FROM wallets
    WHERE user_id IN (p_sender_id, p_receiver_id)
    ORDER BY user_id
    FOR UPDATE;
  SELECT * INTO v_sender FROM wallets WHERE user_id=p_sender_id;
  SELECT * INTO v_receiver FROM wallets WHERE user_id=p_receiver_id;
  IF v_sender.wallet_id IS NULL OR v_receiver.wallet_id IS NULL THEN
    RAISE EXCEPTION 'Sender or receiver wallet not found';
  END IF;
  IF v_sender.status <> 'active' OR v_receiver.status <> 'active' THEN
    RAISE EXCEPTION 'Sender or receiver wallet is inactive';
  END IF;
  UPDATE payments SET source_id=v_sender.wallet_id WHERE payment_id=p_payment_id;
  IF v_sender.balance < p_amount THEN RAISE EXCEPTION 'Insufficient wallet balance'; END IF;

  INSERT INTO ledger_accounts(account_type, owner_id, external_ref, currency)
  VALUES ('CUSTOMER_WALLET', p_sender_id, p_sender_id::TEXT, 'INR'),
         ('CUSTOMER_WALLET', p_receiver_id, p_receiver_id::TEXT, 'INR')
  ON CONFLICT (account_type, external_ref) DO NOTHING;

  UPDATE wallets SET balance=balance-p_amount, updated_at=NOW()
  WHERE wallet_id=v_sender.wallet_id AND balance >= p_amount
  RETURNING * INTO v_sender;
  IF NOT FOUND THEN RAISE EXCEPTION 'Insufficient wallet balance'; END IF;

  UPDATE wallets SET balance=balance+p_amount, updated_at=NOW()
  WHERE wallet_id=v_receiver.wallet_id
  RETURNING * INTO v_receiver;

  v_posting := uuid_generate_v4();
  INSERT INTO ledger_postings(posting_id, reference_type, reference_id, reference_value, description)
  VALUES(v_posting,'PAYMENT',p_payment_id,p_reference_id,'Wallet transfer');

  INSERT INTO ledger_entries(posting_id, ledger_account_id, direction, amount, entry_type)
  SELECT v_posting, ledger_account_id, 'DEBIT', p_amount, 'WALLET_DEBIT'
  FROM ledger_accounts WHERE account_type='CUSTOMER_WALLET' AND external_ref=v_sender.user_id::TEXT
  UNION ALL
  SELECT v_posting, ledger_account_id, 'CREDIT', p_amount, 'WALLET_CREDIT'
  FROM ledger_accounts WHERE account_type='CUSTOMER_WALLET' AND external_ref=v_receiver.user_id::TEXT;

  IF NOT ledger_post_balanced(v_posting) THEN
    RAISE EXCEPTION 'Ledger posting is not balanced';
  END IF;

  INSERT INTO transactions(payment_id,user_id,type,amount,status,reference_id)
  VALUES(p_payment_id,p_sender_id,'DEBIT',p_amount,'SUCCESS',p_reference_id),
        (p_payment_id,p_receiver_id,'CREDIT',p_amount,'SUCCESS',p_reference_id);

  UPDATE payments SET status='SUCCESS', lifecycle_status='SUCCESS', updated_at=NOW()
  WHERE payment_id=p_payment_id
  RETURNING * INTO v_payment;

  RETURN jsonb_build_object(
    'payment', to_jsonb(v_payment),
    'sender_balance', v_sender.balance,
    'receiver_balance', v_receiver.balance,
    'replayed', false
  );
END;
$$;

REVOKE ALL ON FUNCTION process_wallet_transfer(UUID, UUID, UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION process_wallet_transfer(UUID, UUID, UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) TO service_role;

CREATE OR REPLACE FUNCTION process_wallet_merchant_payment(
  p_payment_id UUID,
  p_sender_id UUID,
  p_merchant_id UUID,
  p_amount NUMERIC,
  p_reference_id TEXT,
  p_idempotency_key TEXT,
  p_sender_bank_code TEXT,
  p_receiver_bank_code TEXT,
  p_transfer_type TEXT,
  p_pipeline_stages JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wallet wallets%ROWTYPE;
  v_merchant merchants%ROWTYPE;
  v_payment payments%ROWTYPE;
  v_posting UUID;
  v_inserted INTEGER;
BEGIN
  IF p_amount <= 0 THEN RAISE EXCEPTION 'Amount must be positive'; END IF;
  IF p_amount <> ROUND(p_amount, 2) THEN RAISE EXCEPTION 'Amount may have at most two decimal places'; END IF;

  INSERT INTO payments(
    payment_id, sender_id, merchant_id, amount, payment_mode, status,
    idempotency_key, reference_id, simulated_outcome, sender_bank_code,
    receiver_bank_code, transfer_type, pipeline_stages, source_type,
    lifecycle_status, refund_status
  ) VALUES (
    p_payment_id, p_sender_id, p_merchant_id, p_amount, 'WALLET', 'PENDING',
    p_idempotency_key, p_reference_id, 'APPROVED', p_sender_bank_code,
    p_receiver_bank_code, p_transfer_type, COALESCE(p_pipeline_stages, '[]'::jsonb),
    'WALLET', 'PROCESSING', 'NOT_REFUNDABLE'
  )
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted = 0 THEN
    SELECT * INTO v_payment FROM payments WHERE idempotency_key=p_idempotency_key;
    IF v_payment.payment_id IS NULL THEN
      RAISE EXCEPTION 'Payment idempotency conflict; retry using the existing request key';
    END IF;
    IF v_payment.sender_id <> p_sender_id OR v_payment.merchant_id <> p_merchant_id
       OR v_payment.amount <> p_amount OR v_payment.payment_mode <> 'WALLET' THEN
      RAISE EXCEPTION 'Idempotency key was already used for a different payment';
    END IF;
    SELECT * INTO v_wallet FROM wallets WHERE user_id=v_payment.sender_id;
    SELECT * INTO v_merchant FROM merchants WHERE merchant_id=v_payment.merchant_id;
    RETURN jsonb_build_object(
      'payment', to_jsonb(v_payment),
      'sender_balance', v_wallet.balance,
      'merchant_balance', v_merchant.balance,
      'replayed', true
    );
  END IF;

  SELECT * INTO v_wallet FROM wallets WHERE user_id=p_sender_id FOR UPDATE;
  SELECT * INTO v_merchant FROM merchants WHERE merchant_id=p_merchant_id FOR UPDATE;
  IF v_wallet.wallet_id IS NULL OR v_merchant.merchant_id IS NULL THEN
    RAISE EXCEPTION 'Wallet or merchant not found';
  END IF;
  IF v_wallet.status <> 'active' OR v_merchant.status <> 'active' THEN
    RAISE EXCEPTION 'Wallet or merchant is inactive';
  END IF;
  UPDATE payments SET source_id=v_wallet.wallet_id WHERE payment_id=p_payment_id;
  IF v_wallet.balance < p_amount THEN RAISE EXCEPTION 'Insufficient wallet balance'; END IF;

  INSERT INTO ledger_accounts(account_type, owner_id, external_ref, currency)
  VALUES ('CUSTOMER_WALLET', p_sender_id, p_sender_id::TEXT, 'INR'),
         ('MERCHANT_BALANCE', NULL, p_merchant_id::TEXT, 'INR')
  ON CONFLICT (account_type, external_ref) DO NOTHING;

  UPDATE wallets SET balance=balance-p_amount, updated_at=NOW()
  WHERE wallet_id=v_wallet.wallet_id AND balance >= p_amount
  RETURNING * INTO v_wallet;
  IF NOT FOUND THEN RAISE EXCEPTION 'Insufficient wallet balance'; END IF;

  UPDATE merchants SET balance=balance+p_amount
  WHERE merchant_id=p_merchant_id
  RETURNING * INTO v_merchant;

  v_posting := uuid_generate_v4();
  INSERT INTO ledger_postings(posting_id, reference_type, reference_id, reference_value, description)
  VALUES(v_posting,'PAYMENT',p_payment_id,p_reference_id,'Wallet merchant payment');

  INSERT INTO ledger_entries(posting_id, ledger_account_id, direction, amount, entry_type)
  SELECT v_posting, ledger_account_id, 'DEBIT', p_amount, 'WALLET_DEBIT'
  FROM ledger_accounts WHERE account_type='CUSTOMER_WALLET' AND external_ref=p_sender_id::TEXT
  UNION ALL
  SELECT v_posting, ledger_account_id, 'CREDIT', p_amount, 'MERCHANT_CREDIT'
  FROM ledger_accounts WHERE account_type='MERCHANT_BALANCE' AND external_ref=p_merchant_id::TEXT;

  IF NOT ledger_post_balanced(v_posting) THEN
    RAISE EXCEPTION 'Ledger posting is not balanced';
  END IF;

  INSERT INTO transactions(payment_id,user_id,type,amount,status,reference_id)
  VALUES(p_payment_id,p_sender_id,'DEBIT',p_amount,'SUCCESS',p_reference_id);

  UPDATE payments SET status='SUCCESS', lifecycle_status='SUCCESS', updated_at=NOW()
  WHERE payment_id=p_payment_id
  RETURNING * INTO v_payment;

  RETURN jsonb_build_object(
    'payment', to_jsonb(v_payment),
    'sender_balance', v_wallet.balance,
    'merchant_balance', v_merchant.balance,
    'replayed', false
  );
END;
$$;

REVOKE ALL ON FUNCTION process_wallet_merchant_payment(UUID, UUID, UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION process_wallet_merchant_payment(UUID, UUID, UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) TO service_role;

CREATE OR REPLACE FUNCTION process_wallet_topup(
  p_payment_id UUID,
  p_user_id UUID,
  p_amount NUMERIC,
  p_reference_id TEXT,
  p_idempotency_key TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wallet wallets%ROWTYPE;
  v_payment payments%ROWTYPE;
  v_transaction transactions%ROWTYPE;
  v_posting UUID;
  v_inserted INTEGER;
BEGIN
  IF p_amount <= 0 THEN RAISE EXCEPTION 'Amount must be positive'; END IF;
  IF p_amount <> ROUND(p_amount, 2) THEN RAISE EXCEPTION 'Amount may have at most two decimal places'; END IF;

  INSERT INTO payments(
    payment_id, sender_id, receiver_id, amount, payment_mode, status,
    idempotency_key, reference_id, simulated_outcome, source_type,
    lifecycle_status, refund_status
  ) VALUES (
    p_payment_id, p_user_id, p_user_id, p_amount, 'WALLET', 'PENDING',
    p_idempotency_key, p_reference_id, 'APPROVED', 'WALLET',
    'PROCESSING', 'NOT_REFUNDABLE'
  )
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted = 0 THEN
    SELECT * INTO v_payment FROM payments WHERE idempotency_key=p_idempotency_key;
    IF v_payment.payment_id IS NULL OR v_payment.sender_id <> p_user_id
       OR v_payment.amount <> p_amount OR v_payment.receiver_id <> p_user_id THEN
      RAISE EXCEPTION 'Idempotency key was already used for a different operation';
    END IF;
    SELECT * INTO v_wallet FROM wallets WHERE user_id=v_payment.sender_id;
    SELECT * INTO v_transaction FROM transactions
    WHERE payment_id=v_payment.payment_id AND user_id=p_user_id AND type='CREDIT'
    ORDER BY created_at LIMIT 1;
    RETURN jsonb_build_object(
      'payment', to_jsonb(v_payment),
      'wallet_balance', v_wallet.balance,
      'transaction', to_jsonb(v_transaction),
      'replayed', true
    );
  END IF;

  SELECT * INTO v_wallet FROM wallets WHERE user_id=p_user_id FOR UPDATE;
  IF v_wallet.wallet_id IS NULL OR v_wallet.status <> 'active' THEN
    RAISE EXCEPTION 'Active wallet not found';
  END IF;
  UPDATE payments SET source_id=v_wallet.wallet_id WHERE payment_id=p_payment_id;

  INSERT INTO ledger_accounts(account_type, owner_id, external_ref, currency)
  VALUES ('CUSTOMER_WALLET', p_user_id, p_user_id::TEXT, 'INR'),
         ('SIMULATION_FUNDING', NULL, 'PAYSIM_FUNDING', 'INR')
  ON CONFLICT (account_type, external_ref) DO NOTHING;

  UPDATE wallets SET balance=balance+p_amount, updated_at=NOW()
  WHERE wallet_id=v_wallet.wallet_id
  RETURNING * INTO v_wallet;

  v_posting := uuid_generate_v4();
  INSERT INTO ledger_postings(posting_id, reference_type, reference_id, reference_value, description)
  VALUES(v_posting,'TOPUP',p_payment_id,p_reference_id,'Simulated wallet top-up');

  INSERT INTO ledger_entries(posting_id, ledger_account_id, direction, amount, entry_type)
  SELECT v_posting, ledger_account_id, 'DEBIT', p_amount, 'SIMULATION_FUNDING'
  FROM ledger_accounts WHERE account_type='SIMULATION_FUNDING' AND external_ref='PAYSIM_FUNDING'
  UNION ALL
  SELECT v_posting, ledger_account_id, 'CREDIT', p_amount, 'WALLET_CREDIT'
  FROM ledger_accounts WHERE account_type='CUSTOMER_WALLET' AND external_ref=p_user_id::TEXT;

  IF NOT ledger_post_balanced(v_posting) THEN
    RAISE EXCEPTION 'Ledger posting is not balanced';
  END IF;

  INSERT INTO transactions(payment_id,user_id,type,amount,status,reference_id)
  VALUES(p_payment_id,p_user_id,'CREDIT',p_amount,'SUCCESS',p_reference_id)
  RETURNING * INTO v_transaction;

  UPDATE payments SET status='SUCCESS', lifecycle_status='SUCCESS', updated_at=NOW()
  WHERE payment_id=p_payment_id
  RETURNING * INTO v_payment;

  RETURN jsonb_build_object(
    'payment', to_jsonb(v_payment),
    'wallet_balance', v_wallet.balance,
    'transaction', to_jsonb(v_transaction),
    'replayed', false
  );
END;
$$;
REVOKE ALL ON FUNCTION process_wallet_topup(UUID, UUID, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION process_wallet_topup(UUID, UUID, NUMERIC, TEXT, TEXT) TO service_role;

-- Explicit privileges for the backend service role. RLS protects direct anon access.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchants ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE simulated_credit_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_postings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;

-- Seed one simulation-funding account and mirror existing wallets/cards/merchants
-- into ledger accounts. Balances remain authoritative in their domain tables.
INSERT INTO ledger_accounts(account_type, owner_id, external_ref, currency)
VALUES ('SIMULATION_FUNDING', NULL, 'PAYSIM_FUNDING', 'INR')
ON CONFLICT (account_type, external_ref) DO NOTHING;

INSERT INTO ledger_accounts(account_type, owner_id, external_ref, currency)
SELECT 'CUSTOMER_WALLET', user_id, user_id::TEXT, 'INR'
FROM wallets
ON CONFLICT (account_type, external_ref) DO NOTHING;

INSERT INTO ledger_accounts(account_type, owner_id, external_ref, currency)
SELECT 'CUSTOMER_BANK', user_id, account_id::TEXT, 'INR'
FROM bank_accounts
ON CONFLICT (account_type, external_ref) DO NOTHING;

INSERT INTO ledger_accounts(account_type, owner_id, external_ref, currency)
SELECT 'MERCHANT_BALANCE', NULL, merchant_id::TEXT, 'INR'
FROM merchants
ON CONFLICT (account_type, external_ref) DO NOTHING;
