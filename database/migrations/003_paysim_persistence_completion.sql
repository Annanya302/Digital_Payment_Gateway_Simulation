-- PaySim migration 003: persistent lifecycle, reversals, settlements,
-- reconciliation, idempotency and complete payment/refund RPCs.

ALTER TABLE simulated_credit_cards
  ADD COLUMN IF NOT EXISTS available_credit NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS card_credit_balance NUMERIC(14,2) NOT NULL DEFAULT 0
    CHECK (card_credit_balance >= 0);

UPDATE simulated_credit_cards
SET available_credit = credit_limit - outstanding_balance
WHERE available_credit IS NULL;

ALTER TABLE simulated_credit_cards
  ALTER COLUMN available_credit SET DEFAULT 0,
  ALTER COLUMN available_credit SET NOT NULL;

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS authorization_reference TEXT,
  ADD COLUMN IF NOT EXISTS destination_account_id UUID,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS authorization_response JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS original_source_type VARCHAR(20),
  ADD COLUMN IF NOT EXISTS original_source_id UUID;

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_payment_mode_check;
ALTER TABLE payments ADD CONSTRAINT payments_payment_mode_check
  CHECK (payment_mode IN ('WALLET','UPI','CARD','DEBIT_CARD','CREDIT_CARD','NET_BANKING'));

UPDATE payments
SET original_source_type = COALESCE(original_source_type, source_type),
    original_source_id = COALESCE(original_source_id, source_id)
WHERE original_source_type IS NULL OR original_source_id IS NULL;

CREATE TABLE IF NOT EXISTS payment_status_history (
  history_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  payment_id UUID NOT NULL REFERENCES payments(payment_id) ON DELETE CASCADE,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  reason TEXT,
  actor_id UUID,
  reference_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE refunds
  ADD COLUMN IF NOT EXISTS merchant_id UUID REFERENCES merchants(merchant_id),
  ADD COLUMN IF NOT EXISTS destination_type VARCHAR(20),
  ADD COLUMN IF NOT EXISTS destination_id UUID,
  ADD COLUMN IF NOT EXISTS approved_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS previously_refunded_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reserved_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE refunds ALTER COLUMN status SET DEFAULT 'REQUESTED';
ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_payment_mode_check;
ALTER TABLE refunds ADD CONSTRAINT refunds_payment_mode_check
  CHECK (payment_mode IN ('WALLET','UPI','CARD','DEBIT_CARD','CREDIT_CARD','NET_BANKING'));

CREATE TABLE IF NOT EXISTS reversals (
  reversal_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  payment_id UUID NOT NULL REFERENCES payments(payment_id),
  reversal_status VARCHAR(20) NOT NULL DEFAULT 'REVERSAL_PENDING'
    CHECK (reversal_status IN ('REVERSAL_PENDING','PROCESSING','REVERSED','FAILED')),
  reversal_type VARCHAR(20) NOT NULL DEFAULT 'AUTOMATIC',
  reason TEXT,
  original_source_type VARCHAR(20),
  original_source_id UUID,
  compensating_posting_id UUID REFERENCES ledger_postings(posting_id),
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(payment_id)
);

CREATE TABLE IF NOT EXISTS background_jobs (
  job_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  job_type VARCHAR(50) NOT NULL,
  reference_id UUID,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','LOCKED','PROCESSING','COMPLETED','FAILED')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 5,
  locked_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS idempotency_records (
  idempotency_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(user_id),
  operation VARCHAR(50) NOT NULL,
  idempotency_key VARCHAR(100) NOT NULL,
  request_fingerprint TEXT NOT NULL,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, operation, idempotency_key)
);

CREATE TABLE IF NOT EXISTS merchant_settlements (
  settlement_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  merchant_id UUID NOT NULL REFERENCES merchants(merchant_id),
  gross_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  refund_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  net_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','COMPLETED','FAILED')),
  settlement_reference VARCHAR(50) NOT NULL UNIQUE,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reconciliation_records (
  reconciliation_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  discrepancy_type VARCHAR(60) NOT NULL,
  payment_id UUID REFERENCES payments(payment_id),
  expected_value NUMERIC(14,2),
  actual_value NUMERIC(14,2),
  details JSONB DEFAULT '{}'::jsonb,
  resolution_status VARCHAR(20) NOT NULL DEFAULT 'OPEN'
    CHECK (resolution_status IN ('OPEN','INVESTIGATING','RESOLVED','AUTHORIZED_CORRECTION')),
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

ALTER TABLE ledger_accounts DROP CONSTRAINT IF EXISTS ledger_accounts_account_type_check;
ALTER TABLE ledger_accounts
  ADD CONSTRAINT ledger_accounts_account_type_check
  CHECK (account_type IN (
    'CUSTOMER_WALLET','CUSTOMER_BANK','MERCHANT_BALANCE','MERCHANT_LIABILITY',
    'CARD_RECEIVABLE','CARD_CREDIT','SETTLEMENT_CLEARING','ESCROW',
    'SIMULATION_FUNDING','CARD_ISSUER'
  ));

CREATE INDEX IF NOT EXISTS idx_payment_status_history_payment ON payment_status_history(payment_id, created_at);
CREATE INDEX IF NOT EXISTS idx_refunds_original ON refunds(original_payment_id);
CREATE INDEX IF NOT EXISTS idx_refunds_status ON refunds(status);
CREATE INDEX IF NOT EXISTS idx_reversals_status ON reversals(reversal_status);
CREATE INDEX IF NOT EXISTS idx_background_jobs_ready ON background_jobs(status, next_run_at);

CREATE OR REPLACE FUNCTION record_payment_status(
  p_payment_id UUID,
  p_previous TEXT,
  p_new TEXT,
  p_reason TEXT,
  p_actor UUID
) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO payment_status_history(payment_id, previous_status, new_status, reason, actor_id, reference_id)
  SELECT p_payment_id, p_previous, p_new, p_reason, p_actor, reference_id
  FROM payments WHERE payment_id=p_payment_id;
END;
$$;

CREATE OR REPLACE FUNCTION process_complete_payment(
  p_payment_id UUID,
  p_sender_id UUID,
  p_receiver_id UUID,
  p_merchant_id UUID,
  p_amount NUMERIC,
  p_payment_mode TEXT,
  p_source_type TEXT,
  p_source_id UUID,
  p_reference_id TEXT,
  p_idempotency_key TEXT,
  p_authorization_reference TEXT,
  p_authorization_response JSONB,
  p_pipeline_stages JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public
AS $$
DECLARE
  v_payment payments%ROWTYPE;
  v_wallet wallets%ROWTYPE;
  v_account bank_accounts%ROWTYPE;
  v_card simulated_credit_cards%ROWTYPE;
  v_merchant merchants%ROWTYPE;
  v_posting UUID;
  v_inserted INTEGER;
  v_source_id UUID;
  v_available NUMERIC;
BEGIN
  IF p_amount <= 0 OR p_amount <> ROUND(p_amount,2) THEN
    RAISE EXCEPTION 'Amount must be positive with at most two decimal places';
  END IF;
  IF p_payment_mode NOT IN ('WALLET','UPI','DEBIT_CARD','CREDIT_CARD','NET_BANKING') THEN
    RAISE EXCEPTION 'Unsupported payment method';
  END IF;

  INSERT INTO payments(
    payment_id,sender_id,receiver_id,merchant_id,amount,payment_mode,status,
    idempotency_key,reference_id,simulated_outcome,source_type,source_id,
    original_source_type,original_source_id,destination_account_id,
    authorization_reference,authorization_response,pipeline_stages,
    lifecycle_status,refund_status
  ) VALUES (
    p_payment_id,p_sender_id,p_receiver_id,p_merchant_id,p_amount,
    CASE WHEN p_payment_mode IN ('DEBIT_CARD','CREDIT_CARD') THEN 'CARD'
         WHEN p_payment_mode='NET_BANKING' THEN 'NET_BANKING'
         ELSE p_payment_mode END,
    'PENDING',p_idempotency_key,p_reference_id,'APPROVED',p_source_type,p_source_id,
    p_source_type,p_source_id,p_receiver_id,
    p_authorization_reference,p_authorization_response,p_pipeline_stages,
    'PROCESSING','NOT_REFUNDABLE'
  )
  ON CONFLICT (idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted=ROW_COUNT;

  IF v_inserted=0 THEN
    SELECT * INTO v_payment FROM payments WHERE idempotency_key=p_idempotency_key;
    IF v_payment.payment_id IS NULL OR v_payment.sender_id<>p_sender_id
       OR v_payment.amount<>p_amount THEN
      RAISE EXCEPTION 'Idempotency key was already used for a different request';
    END IF;
    RETURN jsonb_build_object('payment',to_jsonb(v_payment),'replayed',true);
  END IF;

  IF p_payment_mode='WALLET' THEN
    SELECT * INTO v_wallet FROM wallets WHERE user_id=p_sender_id FOR UPDATE;
    IF v_wallet.wallet_id IS NULL OR v_wallet.status<> 'active' OR v_wallet.balance<p_amount THEN
      RAISE EXCEPTION 'Insufficient wallet balance';
    END IF;
    v_source_id=v_wallet.wallet_id;
    UPDATE payments SET source_id=v_source_id,original_source_id=v_source_id
    WHERE payment_id=p_payment_id;
    UPDATE wallets SET balance=balance-p_amount,updated_at=NOW()
    WHERE wallet_id=v_wallet.wallet_id;
  ELSIF p_payment_mode IN ('UPI','DEBIT_CARD','NET_BANKING') THEN
    SELECT * INTO v_account FROM bank_accounts WHERE account_id=p_source_id FOR UPDATE;
    IF v_account.account_id IS NULL OR v_account.user_id<>p_sender_id
       OR v_account.verification_status<> 'VERIFIED' OR v_account.balance<p_amount THEN
      RAISE EXCEPTION 'Insufficient bank balance or invalid source account';
    END IF;
    v_source_id=v_account.account_id;
    UPDATE payments SET source_id=v_source_id,original_source_id=v_source_id
    WHERE payment_id=p_payment_id;
    UPDATE bank_accounts SET balance=balance-p_amount,updated_at=NOW()
    WHERE account_id=v_account.account_id;
  ELSE
    SELECT * INTO v_card FROM simulated_credit_cards WHERE card_id=p_source_id FOR UPDATE;
    IF v_card.card_id IS NULL OR v_card.user_id<>p_sender_id OR v_card.card_status<> 'ACTIVE' THEN
      RAISE EXCEPTION 'Invalid or blocked credit card';
    END IF;
    v_available=v_card.credit_limit-v_card.outstanding_balance;
    IF v_available<p_amount THEN RAISE EXCEPTION 'Credit limit exceeded'; END IF;
    v_source_id=v_card.card_id;
    UPDATE payments SET source_id=v_source_id,original_source_id=v_source_id
    WHERE payment_id=p_payment_id;
    UPDATE simulated_credit_cards
    SET outstanding_balance=outstanding_balance+p_amount,
        available_credit=credit_limit-outstanding_balance-p_amount,
        updated_at=NOW()
    WHERE card_id=v_card.card_id;
  END IF;

  IF p_merchant_id IS NOT NULL THEN
    SELECT * INTO v_merchant FROM merchants WHERE merchant_id=p_merchant_id FOR UPDATE;
    IF v_merchant.merchant_id IS NULL OR v_merchant.status<> 'active' THEN
      RAISE EXCEPTION 'Merchant not found';
    END IF;
    UPDATE merchants SET balance=balance+p_amount WHERE merchant_id=p_merchant_id;
  END IF;

  v_posting:=uuid_generate_v4();
  INSERT INTO ledger_postings(posting_id,reference_type,reference_id,reference_value,description)
  VALUES(v_posting,'PAYMENT',p_payment_id,p_reference_id,'Complete simulated payment');

  INSERT INTO ledger_accounts(account_type,owner_id,external_ref,currency)
  VALUES
    ('CUSTOMER_WALLET',p_sender_id,p_sender_id::TEXT,'INR'),
    ('CUSTOMER_BANK',p_sender_id,p_source_id::TEXT,'INR'),
    ('MERCHANT_BALANCE',NULL,p_merchant_id::TEXT,'INR'),
    ('CARD_RECEIVABLE',p_sender_id,p_source_id::TEXT,'INR'),
    ('SETTLEMENT_CLEARING',NULL,'PAYSIM_CLEARING','INR'),
    ('SIMULATION_FUNDING',NULL,'PAYSIM_FUNDING','INR')
  ON CONFLICT(account_type,external_ref) DO NOTHING;

  IF p_payment_mode='CREDIT_CARD' THEN
    INSERT INTO ledger_entries(posting_id,ledger_account_id,direction,amount,entry_type)
    SELECT v_posting,ledger_account_id,'DEBIT',p_amount,'CARD_RECEIVABLE'
    FROM ledger_accounts WHERE account_type='CARD_RECEIVABLE' AND external_ref=p_source_id::TEXT
    UNION ALL
    SELECT v_posting,ledger_account_id,'CREDIT',p_amount,'MERCHANT_CREDIT'
    FROM ledger_accounts WHERE account_type='MERCHANT_BALANCE' AND external_ref=p_merchant_id::TEXT;
  ELSIF p_payment_mode='WALLET' THEN
    INSERT INTO ledger_entries(posting_id,ledger_account_id,direction,amount,entry_type)
    SELECT v_posting,ledger_account_id,'DEBIT',p_amount,'WALLET_DEBIT'
    FROM ledger_accounts WHERE account_type='CUSTOMER_WALLET' AND external_ref=p_sender_id::TEXT
    UNION ALL
    SELECT v_posting,ledger_account_id,'CREDIT',p_amount,'MERCHANT_CREDIT'
    FROM ledger_accounts WHERE account_type='MERCHANT_BALANCE' AND external_ref=p_merchant_id::TEXT;
  ELSE
    INSERT INTO ledger_entries(posting_id,ledger_account_id,direction,amount,entry_type)
    SELECT v_posting,ledger_account_id,'DEBIT',p_amount,'BANK_DEBIT'
    FROM ledger_accounts WHERE account_type='CUSTOMER_BANK' AND external_ref=p_source_id::TEXT
    UNION ALL
    SELECT v_posting,ledger_account_id,'CREDIT',p_amount,'MERCHANT_CREDIT'
    FROM ledger_accounts WHERE account_type='MERCHANT_BALANCE' AND external_ref=p_merchant_id::TEXT;
  END IF;

  IF NOT ledger_post_balanced(v_posting) THEN
    RAISE EXCEPTION 'Ledger posting is not balanced';
  END IF;

  INSERT INTO transactions(payment_id,user_id,type,amount,status,reference_id)
  VALUES(p_payment_id,p_sender_id,'DEBIT',p_amount,'SUCCESS',p_reference_id);
  UPDATE payments
  SET status='SUCCESS',lifecycle_status='SUCCESS',refund_status='REFUNDABLE',
      completed_at=NOW(),updated_at=NOW()
  WHERE payment_id=p_payment_id
  RETURNING * INTO v_payment;
  PERFORM record_payment_status(p_payment_id,'PROCESSING','SUCCESS','Financial posting committed',p_sender_id);

  RETURN jsonb_build_object('payment',to_jsonb(v_payment),'replayed',false);
END;
$$;

REVOKE ALL ON FUNCTION process_complete_payment(UUID,UUID,UUID,UUID,NUMERIC,TEXT,TEXT,UUID,TEXT,TEXT,TEXT,JSONB,JSONB) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION process_complete_payment(UUID,UUID,UUID,UUID,NUMERIC,TEXT,TEXT,UUID,TEXT,TEXT,TEXT,JSONB,JSONB) TO service_role;

ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_status_check;
ALTER TABLE refunds ADD CONSTRAINT refunds_status_check
  CHECK (status IN ('REQUESTED','PENDING','APPROVED','PROCESSING','SUCCESS','FAILED','REJECTED'));

CREATE OR REPLACE FUNCTION register_customer(
  p_user_id UUID,
  p_name TEXT,
  p_email TEXT,
  p_mobile TEXT,
  p_password_hash TEXT,
  p_pin_hash TEXT,
  p_bank_code TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public
AS $$
DECLARE
  v_user users%ROWTYPE;
  v_wallet wallets%ROWTYPE;
  v_account bank_accounts%ROWTYPE;
  v_bank banks%ROWTYPE;
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE lower(email)=lower(p_email)) THEN
    RAISE EXCEPTION 'Email is already registered';
  END IF;
  IF EXISTS (SELECT 1 FROM users WHERE mobile=p_mobile) THEN
    RAISE EXCEPTION 'Mobile number is already registered';
  END IF;

  INSERT INTO users(user_id,name,email,mobile,password_hash,pin_hash,role,status)
  VALUES(p_user_id,p_name,lower(p_email),p_mobile,p_password_hash,p_pin_hash,'customer','active')
  RETURNING * INTO v_user;

  INSERT INTO wallets(wallet_id,user_id,balance,currency,daily_limit,status)
  VALUES(uuid_generate_v4(),p_user_id,0,'INR',50000,'active')
  RETURNING * INTO v_wallet;

  SELECT * INTO v_bank FROM banks WHERE code=p_bank_code;
  IF v_bank.bank_id IS NULL THEN RAISE EXCEPTION 'Invalid simulated bank'; END IF;

  INSERT INTO bank_accounts(
    account_id,user_id,bank_id,bank_name,bank_code,account_number,ifsc_code,
    account_type,balance,is_primary,verification_status
  ) VALUES (
    uuid_generate_v4(),p_user_id,v_bank.bank_id,v_bank.name,v_bank.code,
    v_bank.code||lpad((floor(random()*9000000000)+1000000000)::bigint::text,10,'0'),
    v_bank.ifsc_prefix||lpad((floor(random()*9000)+1000)::text,4,'0'),
    'SAVINGS',0,true,'VERIFIED'
  ) RETURNING * INTO v_account;

  INSERT INTO ledger_accounts(account_type,owner_id,external_ref,currency)
  VALUES
    ('CUSTOMER_WALLET',p_user_id,p_user_id::TEXT,'INR'),
    ('CUSTOMER_BANK',p_user_id,v_account.account_id::TEXT,'INR')
  ON CONFLICT(account_type,external_ref) DO NOTHING;

  RETURN jsonb_build_object(
    'user',to_jsonb(v_user),
    'wallet',to_jsonb(v_wallet),
    'bank_account',to_jsonb(v_account)
  );
END;
$$;

REVOKE ALL ON FUNCTION register_customer(UUID,TEXT,TEXT,TEXT,TEXT,TEXT,TEXT) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION register_customer(UUID,TEXT,TEXT,TEXT,TEXT,TEXT,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION request_refund(
  p_refund_id UUID,
  p_payment_id UUID,
  p_user_id UUID,
  p_approver_id UUID,
  p_amount NUMERIC,
  p_reason TEXT,
  p_reference_id TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public
AS $$
DECLARE
  v_payment payments%ROWTYPE;
  v_reserved NUMERIC;
  v_remaining NUMERIC;
  v_refund refunds%ROWTYPE;
BEGIN
  SELECT * INTO v_payment FROM payments WHERE payment_id=p_payment_id FOR UPDATE;
  IF v_payment.payment_id IS NULL OR v_payment.status<> 'SUCCESS' THEN
    RAISE EXCEPTION 'Only successful payments can be refunded';
  END IF;
  IF v_payment.sender_id<>p_user_id THEN RAISE EXCEPTION 'Not authorized to request this refund'; END IF;
  IF p_amount<=0 OR p_amount<>ROUND(p_amount,2) THEN RAISE EXCEPTION 'Invalid refund amount'; END IF;

  SELECT COALESCE(SUM(amount),0) INTO v_reserved
  FROM refunds
  WHERE original_payment_id=p_payment_id
    AND status IN ('REQUESTED','PENDING','APPROVED','PROCESSING','SUCCESS');
  v_remaining=v_payment.amount-v_reserved;
  IF p_amount>v_remaining THEN RAISE EXCEPTION 'Refund amount exceeds the remaining refundable amount'; END IF;

  INSERT INTO refunds(
    refund_id,original_payment_id,user_id,approver_user_id,merchant_id,
    amount,payment_mode,status,reason,reference_id,reserved_amount
  ) VALUES(
    p_refund_id,p_payment_id,p_user_id,p_approver_id,v_payment.merchant_id,
    p_amount,v_payment.payment_mode,'PENDING',p_reason,p_reference_id,p_amount
  ) RETURNING * INTO v_refund;
  RETURN to_jsonb(v_refund);
END;
$$;

REVOKE ALL ON FUNCTION request_refund(UUID,UUID,UUID,UUID,NUMERIC,TEXT,TEXT) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION request_refund(UUID,UUID,UUID,UUID,NUMERIC,TEXT,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION approve_refund(
  p_refund_id UUID,
  p_approver_id UUID,
  p_decision TEXT,
  p_response_reason TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public
AS $$
DECLARE
  v_refund refunds%ROWTYPE;
  v_payment payments%ROWTYPE;
  v_wallet wallets%ROWTYPE;
  v_account bank_accounts%ROWTYPE;
  v_card simulated_credit_cards%ROWTYPE;
  v_merchant merchants%ROWTYPE;
  v_posting UUID;
  v_transaction UUID;
  v_reduce NUMERIC;
  v_excess NUMERIC;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE refund_id=p_refund_id FOR UPDATE;
  IF v_refund.refund_id IS NULL THEN RAISE EXCEPTION 'Refund request not found'; END IF;
  IF v_refund.approver_user_id<>p_approver_id THEN RAISE EXCEPTION 'Not authorized to approve this refund'; END IF;
  IF v_refund.status<> 'PENDING' THEN RAISE EXCEPTION 'Refund request has already been decided'; END IF;
  SELECT * INTO v_payment FROM payments WHERE payment_id=v_refund.original_payment_id FOR UPDATE;
  IF v_payment.original_source_type IS NULL THEN
    v_payment.original_source_type=v_payment.source_type;
  END IF;
  IF v_payment.original_source_id IS NULL THEN
    v_payment.original_source_id=v_payment.source_id;
  END IF;

  IF p_decision='REJECTED' THEN
    UPDATE refunds SET status='REJECTED',reserved_amount=0,response_reason=p_response_reason,
      resolved_at=NOW(),updated_at=NOW() WHERE refund_id=p_refund_id RETURNING * INTO v_refund;
    RETURN to_jsonb(v_refund);
  END IF;
  IF p_decision<> 'APPROVED' THEN RAISE EXCEPTION 'Invalid refund decision'; END IF;

  IF v_payment.original_source_type='WALLET' THEN
    SELECT * INTO v_wallet FROM wallets WHERE wallet_id=v_payment.original_source_id FOR UPDATE;
    UPDATE wallets SET balance=balance+v_refund.amount,updated_at=NOW()
    WHERE wallet_id=v_wallet.wallet_id RETURNING * INTO v_wallet;
  ELSIF v_payment.original_source_type IN ('UPI','DEBIT_CARD','NET_BANKING') THEN
    SELECT * INTO v_account FROM bank_accounts WHERE account_id=v_payment.original_source_id FOR UPDATE;
    UPDATE bank_accounts SET balance=balance+v_refund.amount,updated_at=NOW()
    WHERE account_id=v_account.account_id RETURNING * INTO v_account;
  ELSIF v_payment.original_source_type='CREDIT_CARD' OR v_payment.payment_mode='CARD' THEN
    SELECT * INTO v_card FROM simulated_credit_cards WHERE card_id=v_payment.original_source_id FOR UPDATE;
    v_reduce=LEAST(v_card.outstanding_balance,v_refund.amount);
    v_excess=v_refund.amount-v_reduce;
    UPDATE simulated_credit_cards
    SET outstanding_balance=outstanding_balance-v_reduce,
        available_credit=credit_limit-(outstanding_balance-v_reduce),
        card_credit_balance=card_credit_balance+v_excess,
        updated_at=NOW()
    WHERE card_id=v_card.card_id RETURNING * INTO v_card;
  END IF;

  IF v_payment.merchant_id IS NOT NULL THEN
    SELECT * INTO v_merchant FROM merchants WHERE merchant_id=v_payment.merchant_id FOR UPDATE;
    IF v_merchant.balance<v_refund.amount THEN RAISE EXCEPTION 'Merchant funding is insufficient for refund'; END IF;
    UPDATE merchants SET balance=balance-v_refund.amount WHERE merchant_id=v_merchant.merchant_id;
  END IF;

  v_posting:=uuid_generate_v4();
  INSERT INTO ledger_postings(posting_id,reference_type,reference_id,reference_value,description)
  VALUES(v_posting,'REFUND',v_refund.refund_id,v_refund.reference_id,'Compensating refund posting');

  IF v_payment.original_source_type='CREDIT_CARD' OR v_payment.payment_mode='CARD' THEN
    INSERT INTO ledger_entries(posting_id,ledger_account_id,direction,amount,entry_type)
    SELECT v_posting,ledger_account_id,'CREDIT',v_refund.amount,'CARD_REFUND'
    FROM ledger_accounts WHERE account_type='CARD_RECEIVABLE' AND external_ref=v_payment.original_source_id::TEXT
    UNION ALL
    SELECT v_posting,ledger_account_id,'DEBIT',v_refund.amount,'MERCHANT_DEBIT'
    FROM ledger_accounts WHERE account_type='MERCHANT_BALANCE' AND external_ref=v_payment.merchant_id::TEXT;
  ELSE
    INSERT INTO ledger_entries(posting_id,ledger_account_id,direction,amount,entry_type)
    SELECT v_posting,ledger_account_id,'CREDIT',v_refund.amount,'SOURCE_CREDIT'
    FROM ledger_accounts
    WHERE (account_type='CUSTOMER_WALLET' AND external_ref=v_payment.sender_id::TEXT)
       OR (account_type='CUSTOMER_BANK' AND external_ref=v_payment.original_source_id::TEXT)
    UNION ALL
    SELECT v_posting,ledger_account_id,'DEBIT',v_refund.amount,'MERCHANT_DEBIT'
    FROM ledger_accounts WHERE account_type='MERCHANT_BALANCE' AND external_ref=v_payment.merchant_id::TEXT;
  END IF;

  IF NOT ledger_post_balanced(v_posting) THEN RAISE EXCEPTION 'Refund ledger posting is not balanced'; END IF;

  v_transaction:=uuid_generate_v4();
  INSERT INTO transactions(transaction_id,payment_id,user_id,type,amount,status,reference_id)
  VALUES(v_transaction,v_payment.payment_id,v_refund.user_id,'REFUND',v_refund.amount,'SUCCESS',v_refund.reference_id);

  UPDATE refunds SET status='SUCCESS',approved_amount=v_refund.amount,
    previously_refunded_amount=COALESCE(previously_refunded_amount,0)+v_refund.amount,
    reserved_amount=0,destination_type=v_payment.original_source_type,
    destination_id=v_payment.original_source_id,response_reason=p_response_reason,
    resolved_at=NOW(),updated_at=NOW()
  WHERE refund_id=p_refund_id RETURNING * INTO v_refund;
  RETURN to_jsonb(v_refund);
END;
$$;

REVOKE ALL ON FUNCTION approve_refund(UUID,UUID,TEXT,TEXT) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION approve_refund(UUID,UUID,TEXT,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION process_payment_reversal(
  p_reversal_id UUID,
  p_payment_id UUID,
  p_reason TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public
AS $$
DECLARE
  v_payment payments%ROWTYPE;
  v_reversal reversals%ROWTYPE;
  v_wallet wallets%ROWTYPE;
  v_account bank_accounts%ROWTYPE;
  v_card simulated_credit_cards%ROWTYPE;
  v_posting UUID;
BEGIN
  SELECT * INTO v_payment FROM payments WHERE payment_id=p_payment_id FOR UPDATE;
  IF v_payment.status NOT IN ('SUCCESS','PENDING') THEN
    RAISE EXCEPTION 'Payment is not eligible for reversal';
  END IF;
  INSERT INTO reversals(reversal_id,payment_id,reversal_status,reversal_type,reason,
    original_source_type,original_source_id)
  VALUES(p_reversal_id,p_payment_id,'REVERSAL_PENDING','AUTOMATIC',p_reason,
    v_payment.original_source_type,v_payment.original_source_id)
  ON CONFLICT(payment_id) DO NOTHING;
  SELECT * INTO v_reversal FROM reversals WHERE payment_id=p_payment_id;
  IF v_reversal.reversal_status='REVERSED' THEN
    RETURN to_jsonb(v_reversal);
  END IF;

  IF v_payment.original_source_type='WALLET' THEN
    UPDATE wallets SET balance=balance+v_payment.amount,updated_at=NOW()
    WHERE wallet_id=v_payment.original_source_id;
  ELSIF v_payment.original_source_type IN ('UPI','DEBIT_CARD','NET_BANKING') THEN
    UPDATE bank_accounts SET balance=balance+v_payment.amount,updated_at=NOW()
    WHERE account_id=v_payment.original_source_id;
  ELSIF v_payment.original_source_type='CREDIT_CARD' OR v_payment.payment_mode='CARD' THEN
    UPDATE simulated_credit_cards
    SET outstanding_balance=GREATEST(0,outstanding_balance-v_payment.amount),
        available_credit=credit_limit-GREATEST(0,outstanding_balance-v_payment.amount),
        updated_at=NOW()
    WHERE card_id=v_payment.original_source_id;
  END IF;

  v_posting:=uuid_generate_v4();
  INSERT INTO ledger_postings(posting_id,reference_type,reference_id,reference_value,description)
  VALUES(v_posting,'REVERSAL',v_reversal.reversal_id,p_payment_id::TEXT,'Compensating reversal posting');
  INSERT INTO ledger_entries(posting_id,ledger_account_id,direction,amount,entry_type)
  SELECT v_posting,ledger_account_id,'CREDIT',v_payment.amount,'REVERSAL_CREDIT'
  FROM ledger_accounts
  WHERE external_ref=v_payment.original_source_id::TEXT
  UNION ALL
  SELECT v_posting,ledger_account_id,'DEBIT',v_payment.amount,'REVERSAL_DEBIT'
  FROM ledger_accounts
  WHERE external_ref=v_payment.merchant_id::TEXT;
  IF NOT ledger_post_balanced(v_posting) THEN RAISE EXCEPTION 'Reversal ledger posting is not balanced'; END IF;

  UPDATE payments SET status='REVERSED',lifecycle_status='REVERSED',
    reversal_status='REVERSED',reversal_reason=p_reason,updated_at=NOW()
  WHERE payment_id=p_payment_id;
  UPDATE reversals SET reversal_status='REVERSED',executed_at=NOW(),
    compensating_posting_id=v_posting,updated_at=NOW()
  WHERE payment_id=p_payment_id RETURNING * INTO v_reversal;
  RETURN to_jsonb(v_reversal);
END;
$$;

REVOKE ALL ON FUNCTION process_payment_reversal(UUID,UUID,TEXT) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION process_payment_reversal(UUID,UUID,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION process_bank_topup(
  p_payment_id UUID,
  p_user_id UUID,
  p_account_id UUID,
  p_amount NUMERIC,
  p_reference_id TEXT,
  p_idempotency_key TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public
AS $$
DECLARE
  v_account bank_accounts%ROWTYPE;
  v_payment payments%ROWTYPE;
  v_transaction transactions%ROWTYPE;
  v_posting UUID;
  v_inserted INTEGER;
BEGIN
  IF p_amount<=0 OR p_amount<>ROUND(p_amount,2) THEN
    RAISE EXCEPTION 'Invalid top-up amount';
  END IF;
  INSERT INTO payments(
    payment_id,sender_id,receiver_id,amount,payment_mode,status,idempotency_key,
    reference_id,source_type,source_id,original_source_type,original_source_id,
    lifecycle_status,refund_status
  ) VALUES(
    p_payment_id,p_user_id,p_user_id,p_amount,'NET_BANKING','PENDING',p_idempotency_key,
    p_reference_id,'BANK_ACCOUNT',p_account_id,'BANK_ACCOUNT',p_account_id,
    'PROCESSING','NOT_REFUNDABLE'
  ) ON CONFLICT(idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted=ROW_COUNT;
  IF v_inserted=0 THEN
    SELECT * INTO v_payment FROM payments WHERE idempotency_key=p_idempotency_key;
    RETURN jsonb_build_object('payment',to_jsonb(v_payment),'replayed',true);
  END IF;

  SELECT * INTO v_account FROM bank_accounts
  WHERE account_id=p_account_id AND user_id=p_user_id FOR UPDATE;
  IF v_account.account_id IS NULL OR v_account.verification_status<> 'VERIFIED' THEN
    RAISE EXCEPTION 'Bank account not found or not verified';
  END IF;

  UPDATE bank_accounts SET balance=balance+p_amount,updated_at=NOW()
  WHERE account_id=p_account_id RETURNING * INTO v_account;

  INSERT INTO ledger_accounts(account_type,owner_id,external_ref,currency)
  VALUES
    ('CUSTOMER_BANK',p_user_id,p_account_id::TEXT,'INR'),
    ('SIMULATION_FUNDING',NULL,'PAYSIM_FUNDING','INR')
  ON CONFLICT(account_type,external_ref) DO NOTHING;

  v_posting:=uuid_generate_v4();
  INSERT INTO ledger_postings(posting_id,reference_type,reference_id,reference_value,description)
  VALUES(v_posting,'TOPUP',p_payment_id,p_reference_id,'Simulated bank account top-up');
  INSERT INTO ledger_entries(posting_id,ledger_account_id,direction,amount,entry_type)
  SELECT v_posting,ledger_account_id,'DEBIT',p_amount,'SIMULATION_FUNDING'
  FROM ledger_accounts WHERE account_type='SIMULATION_FUNDING' AND external_ref='PAYSIM_FUNDING'
  UNION ALL
  SELECT v_posting,ledger_account_id,'CREDIT',p_amount,'BANK_CREDIT'
  FROM ledger_accounts WHERE account_type='CUSTOMER_BANK' AND external_ref=p_account_id::TEXT;
  IF NOT ledger_post_balanced(v_posting) THEN RAISE EXCEPTION 'Ledger posting is not balanced'; END IF;

  INSERT INTO transactions(payment_id,user_id,type,amount,status,reference_id)
  VALUES(p_payment_id,p_user_id,'CREDIT',p_amount,'SUCCESS',p_reference_id)
  RETURNING * INTO v_transaction;
  UPDATE payments SET status='SUCCESS',lifecycle_status='SUCCESS',completed_at=NOW(),updated_at=NOW()
  WHERE payment_id=p_payment_id RETURNING * INTO v_payment;

  RETURN jsonb_build_object(
    'account',to_jsonb(v_account),
    'payment',to_jsonb(v_payment),
    'transaction',to_jsonb(v_transaction),
    'replayed',false
  );
END;
$$;

REVOKE ALL ON FUNCTION process_bank_topup(UUID,UUID,UUID,NUMERIC,TEXT,TEXT) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION process_bank_topup(UUID,UUID,UUID,NUMERIC,TEXT,TEXT) TO service_role;
