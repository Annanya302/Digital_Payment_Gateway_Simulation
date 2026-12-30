'use client';

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  FlaskConical,
  Play,
  Wallet,
  Eye,
  AlertCircle,
  Store,
  SendHorizontal,
  Sparkles,
} from 'lucide-react';
import { useAuth } from '../../lib/auth-context';
import { api, PaymentSimulationError } from '../../lib/api';
import { Merchant, PaymentMode, PaymentReceipt } from '../../lib/types';
import SimulatorControls, { SimulatorConfig } from '../../components/SimulatorControls';
import LivePaymentExecutionModal from '../../components/LivePaymentExecutionModal';
import ReceiptModal from '../../components/ReceiptModal';

interface RunEntry {
  id: string;
  label: string;
  receipt: PaymentReceipt;
}

export default function SimulationLabPage() {
  const { user, wallet, refreshProfile } = useAuth();
  const router = useRouter();

  const [flowType, setFlowType] = useState<'P2P' | 'MERCHANT'>('P2P');
  const [receiverIdentifier, setReceiverIdentifier] = useState('ananya.iyer@example.in');
  const [merchants, setMerchants] = useState<Merchant[]>([]);
  const [selectedMerchantId, setSelectedMerchantId] = useState('');
  const [amount, setAmount] = useState('1200');
  const [paymentMode, setPaymentMode] = useState<PaymentMode>('WALLET');
  const [pin, setPin] = useState('1234');
  const [cardNumber, setCardNumber] = useState('4111 2222 3333 4444');
  const [simConfig, setSimConfig] = useState<SimulatorConfig>({ selection: 'APPROVED' });

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isLiveModalOpen, setIsLiveModalOpen] = useState(false);
  const [activeReceipt, setActiveReceipt] = useState<PaymentReceipt | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [labError, setLabError] = useState<string | null>(null);

  const [runHistory, setRunHistory] = useState<RunEntry[]>([]);
  const [isReceiptOpen, setIsReceiptOpen] = useState(false);
  const [modalReceipt, setModalReceipt] = useState<PaymentReceipt | null>(null);
  const [, setTick] = useState(0);

  useEffect(() => {
    if (user && user.role !== 'admin') {
      api
        .getMerchants()
        .then((data) => {
          setMerchants(data || []);
          if (data && data.length > 0) setSelectedMerchantId(data[0].merchant_id);
        })
        .catch(() => setLabError('Unable to load merchants. Merchant payments may be unavailable.'));
    }
  }, [user]);

  // Poll any PENDING runs in the right-hand queue every 500ms even if modal was minimized
  const pendingIdsKey = runHistory
    .filter((r) => r.receipt.status === 'PENDING')
    .map((r) => r.receipt.paymentId)
    .join(',');

  useEffect(() => {
    if (!pendingIdsKey) return;
    const ids = pendingIdsKey.split(',').filter(Boolean);

    const poll = setInterval(async () => {
      let changed = false;
      const updates: Record<string, PaymentReceipt> = {};
      await Promise.all(
        ids.map(async (id) => {
          try {
            const latest = await api.getPaymentDetails(id);
            if (latest) {
              updates[id] = latest;
              if (latest.status !== 'PENDING') changed = true;
            }
          } catch {
            // ignore transient errors
          }
        })
      );

      setRunHistory((prev) =>
        prev.map((entry) =>
          updates[entry.receipt.paymentId]
            ? { ...entry, receipt: updates[entry.receipt.paymentId] }
            : entry
        )
      );

      if (activeReceipt && updates[activeReceipt.paymentId]) {
        setActiveReceipt(updates[activeReceipt.paymentId]);
      }

      if (changed) {
        await refreshProfile();
      }
    }, 500);

    const ticker = setInterval(() => setTick((t) => t + 1), 150);

    return () => {
      clearInterval(poll);
      clearInterval(ticker);
    };
  }, [pendingIdsKey]);

  const upsertRun = (receipt: PaymentReceipt, label: string) => {
    setRunHistory((prev) => {
      const idx = prev.findIndex((r) => r.receipt.paymentId === receipt.paymentId);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...copy[idx], receipt };
        return copy;
      }
      return [{ id: receipt.paymentId, label, receipt }, ...prev].slice(0, 15);
    });
  };

  const executeSimulation = async () => {
    if (!user || user.role === 'admin') return;
    setLabError(null);
    setLiveError(null);

    const effAmount = parseFloat(amount);

    if (isNaN(effAmount) || effAmount <= 0) {
      setLabError('Enter a valid amount greater than ₹0.');
      return;
    }
    if (effAmount > 25000) {
      setLabError('Enter an amount of ₹25,000 or less.');
      return;
    }
    if (!/^\d{4}$/.test(pin.trim())) {
      setLabError('Enter your 4-digit authorization PIN.');
      return;
    }
    if (flowType === 'P2P' && receiverIdentifier.trim().toLowerCase() === user.email.toLowerCase()) {
      setLabError('You cannot send money to your own account.');
      return;
    }
    if (flowType === 'MERCHANT' && !selectedMerchantId) {
      setLabError('No merchant is available for payment right now.');
      return;
    }

    const basePayload: any = {
      amount: effAmount,
      paymentMode,
      pin: pin.trim(),
      simulatedOutcome: simConfig.selection,
    };

    if (paymentMode === 'CARD') {
      basePayload.cardDetails = {
        cardNumber: cardNumber.replace(/\s/g, ''),
        expiry: '12/28',
        cvv: '123',
      };
    }

    setIsSubmitting(true);
    setActiveReceipt(null);
    setIsLiveModalOpen(true);

    try {
      const result: PaymentReceipt =
        flowType === 'P2P'
          ? await api.sendMoney(
              { ...basePayload, receiverIdentifier: receiverIdentifier.trim() }
            )
          : await api.payMerchant(
              { ...basePayload, merchantId: selectedMerchantId }
            );

      setActiveReceipt(result);
      upsertRun(
        result,
        `${flowType === 'P2P' ? 'P2P transfer' : 'Merchant payment'} • ${
          simConfig.selection === 'TIMEOUT' ? 'Simulated timeout' : 'Normal payment'
        }`
      );
      await refreshProfile();
    } catch (err: any) {
      if (err instanceof PaymentSimulationError && err.receipt) {
        setActiveReceipt(err.receipt);
        upsertRun(
          err.receipt,
          `${flowType === 'P2P' ? 'P2P transfer' : 'Merchant payment'} • ${
            simConfig.selection === 'TIMEOUT' ? 'Simulated timeout' : 'Normal payment'
          }`
        );
        await refreshProfile();
      } else {
        setLiveError(err.message || 'Simulation request failed');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const pendingRuns = runHistory.filter((r) => r.receipt.status === 'PENDING');

  if (!user) {
    return (
      <div className="max-w-5xl mx-auto space-y-8">
        <div className="bg-white rounded-3xl border border-slate-200 p-8 text-center space-y-4 shadow-sm">
          <div className="w-12 h-12 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center mx-auto">
            <FlaskConical className="w-6 h-6" />
          </div>
          <h1 className="text-2xl font-black text-slate-900">Payment Simulation Lab</h1>
          <p className="text-xs text-slate-600 max-w-xl mx-auto">
            Sign in to send a simulated payment and see its real-time result.
          </p>
          <div className="flex justify-center gap-3">
            <Link
              href="/login?email=aarav.mehta@example.in"
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold shadow-sm"
            >
              Sign In as Aarav (Demo)
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (user.role === 'admin') {
    return (
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="bg-amber-50 border border-amber-200 rounded-3xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-black text-slate-900">Simulation monitoring</h1>
            <p className="text-xs text-amber-900 mt-1">
              Use the bank and transaction pages to review service health and payment activity.
            </p>
          </div>
          <div className="flex gap-2">
            <Link href="/admin/banks" className="px-4 py-2 bg-amber-600 text-white rounded-xl text-xs font-bold">
              Toggle Bank Outages
            </Link>
            <Link href="/admin/transactions" className="px-4 py-2 bg-slate-900 text-white rounded-xl text-xs font-bold">
              Monitor Transactions
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      {/* Top Header & Live Balance Ticker */}
      <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white rounded-3xl p-6 shadow-xl border border-indigo-900/40">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5">
          <div>
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-indigo-500/20 border border-indigo-400/30 text-indigo-300 text-[10px] font-bold uppercase tracking-wider mb-2">
              <Sparkles className="w-3 h-3" />
              <span>Live payment flow</span>
            </div>
            <h1 className="text-2xl font-black tracking-tight">Payment Simulation Lab</h1>
            <p className="text-xs text-slate-300 mt-1">
              Send a normal payment or simulate a bank timeout. The timeout does not debit your balance.
            </p>
          </div>

          <div className="w-full sm:w-48 shrink-0">
            <div className="w-full bg-white/10 backdrop-blur-sm border border-white/10 rounded-2xl px-4 py-3">
              <div className="flex items-center gap-1.5 text-[10px] text-indigo-200 uppercase font-bold">
                <Wallet className="w-3.5 h-3.5" />
                <span>Wallet</span>
              </div>
              <p className="text-lg font-black mt-0.5">
                ₹{(wallet?.balance ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
              </p>
            </div>

          </div>
        </div>
      </div>

      {labError && (
        <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
          <span>{labError}</span>
        </div>
      )}

      {/* Main Workbench Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Payment form */}
        <div className="lg:col-span-7 bg-white rounded-3xl border border-slate-200 p-6 shadow-sm space-y-5">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-black text-slate-900">Payment details</h2>
            <div className="flex bg-slate-100 p-1 rounded-xl text-xs font-bold">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setFlowType('P2P')}
                className={`px-3 py-1 rounded-lg flex items-center gap-1 transition-all ${
                  flowType === 'P2P' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'
                }`}
              >
                <SendHorizontal className="w-3.5 h-3.5" />
                <span>P2P Transfer</span>
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setFlowType('MERCHANT')}
                className={`px-3 py-1 rounded-lg flex items-center gap-1 transition-all ${
                  flowType === 'MERCHANT' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'
                }`}
              >
                <Store className="w-3.5 h-3.5" />
                <span>Merchant</span>
              </button>
            </div>
          </div>

          <SimulatorControls
            config={simConfig}
            onChange={setSimConfig}
            disabled={isSubmitting}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {flowType === 'P2P' ? (
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">Recipient</label>
                <select
                  value={receiverIdentifier}
                  onChange={(e) => setReceiverIdentifier(e.target.value)}
                  disabled={isSubmitting}
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-xs font-semibold bg-slate-50"
                >
                  <option value="ananya.iyer@example.in">Ananya Iyer (SBI • ananya.iyer@example.in)</option>
                  <option value="vihaan.kapoor@example.in">Vihaan Kapoor (ICICI • vihaan.kapoor@example.in)</option>
                </select>
              </div>
            ) : (
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">Merchant</label>
                <select
                  value={selectedMerchantId}
                  onChange={(e) => setSelectedMerchantId(e.target.value)}
                  disabled={isSubmitting || merchants.length === 0}
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-xs font-semibold bg-slate-50"
                >
                  {merchants.map((m) => (
                    <option key={m.merchant_id} value={m.merchant_id}>
                      {m.name} ({m.bank_code || 'ICICI'})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">Amount (₹)</label>
              <input
                type="number"
                step="0.01"
                min="1"
                max="25000"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                disabled={isSubmitting}
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm font-bold text-slate-900"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">Payment method</label>
              <select
                value={paymentMode}
                onChange={(e) => setPaymentMode(e.target.value as PaymentMode)}
                disabled={isSubmitting}
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-xs font-semibold bg-slate-50"
              >
                <option value="WALLET">ApexPay Wallet</option>
                <option value="UPI">Simulated UPI 2.0 (NPCI)</option>
                <option value="CARD">Simulated Card (Visa / RuPay)</option>
                <option value="NET_BANKING">Net Banking (IMPS / NEFT)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Authorization PIN <span className="text-slate-400 font-normal">(Default: 1234)</span>
              </label>
              <input
                type="password"
                maxLength={4}
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                disabled={isSubmitting}
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm font-mono font-bold tracking-widest"
              />
            </div>
          </div>

          {paymentMode === 'CARD' && (
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Demo card number
              </label>
              <input
                type="text"
                value={cardNumber}
                onChange={(e) => setCardNumber(e.target.value)}
                disabled={isSubmitting}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-mono font-bold"
              />
            </div>
          )}

          <button
            type="button"
            disabled={isSubmitting}
            onClick={executeSimulation}
            className="w-full py-3.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-sm rounded-2xl shadow-lg shadow-indigo-200 transition-all flex items-center justify-center gap-2 disabled:opacity-50"
          >
            <Play className="w-4 h-4" />
            <span>{isSubmitting ? 'Processing payment…' : 'Send payment'}</span>
          </button>
        </div>

        {/* Right: Live Session Stream & Active Stuck Queue */}
        <div className="lg:col-span-5 bg-white rounded-3xl border border-slate-200 p-6 shadow-sm flex flex-col">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-base font-black text-slate-900">Recent payment activity</h2>
              <p className="text-[11px] text-slate-500">
                  Status updates for payments you send from this page
              </p>
            </div>
            {pendingRuns.length > 0 && (
              <span className="px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold animate-pulse">
                {pendingRuns.length} Pending
              </span>
            )}
          </div>

          {runHistory.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center py-12 text-slate-400 space-y-2">
              <FlaskConical className="w-10 h-10 text-slate-300" />
              <p className="text-xs font-semibold text-slate-500">No payments yet</p>
              <p className="text-[11px] max-w-xs">
                Your payment status and receipt will appear here after you send a payment.
              </p>
            </div>
          ) : (
            <div className="space-y-3 overflow-y-auto max-h-[540px] pr-1">
              {runHistory.map((entry) => {
                const r = entry.receipt;
                const isPend = r.status === 'PENDING';
                const isRev = r.status === 'REVERSED';
                const isSucc = r.status === 'SUCCESS';

                const remMs =
                  isPend && r.rollbackAt
                    ? Math.max(0, new Date(r.rollbackAt).getTime() - Date.now())
                    : 0;

                return (
                  <div
                    key={entry.id}
                    className={`p-3.5 rounded-2xl border space-y-2 transition-all ${
                      isPend
                        ? 'bg-amber-50/70 border-amber-300 ring-1 ring-amber-200'
                        : isRev
                        ? 'bg-purple-50/60 border-purple-200'
                        : isSucc
                        ? 'bg-emerald-50/40 border-emerald-200'
                        : 'bg-rose-50/40 border-rose-200'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[11px] font-bold text-slate-900">{entry.label}</span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${
                              isPend
                                ? 'bg-amber-500 text-white animate-pulse'
                                : isRev
                                ? 'bg-purple-600 text-white'
                                : isSucc
                                ? 'bg-emerald-600 text-white'
                                : 'bg-rose-600 text-white'
                            }`}
                          >
                            {r.status}
                          </span>
                        </div>
                        <p className="text-[10px] font-mono text-slate-500 mt-0.5">
                          {r.referenceId} • {r.paymentMode}
                        </p>
                      </div>
                      <span className="text-sm font-black text-slate-900">
                        ₹{r.amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                      </span>
                    </div>

                    {isPend && (
                      <div className="space-y-1">
                        <div className="flex justify-between text-[10px] font-mono text-amber-800 font-bold">
                          <span>Stuck in clearing escrow...</span>
                          <span>Rollback in {(remMs / 1000).toFixed(1)}s</span>
                        </div>
                        <div className="w-full h-1.5 bg-amber-200 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-amber-600 transition-all duration-100"
                            style={{
                              width: `${Math.min(
                                100,
                                Math.max(8, 100 - (remMs / (r.rollbackEtaMs || 5500)) * 100)
                              )}%`,
                            }}
                          />
                        </div>
                      </div>
                    )}

                    <div className="flex items-center justify-between pt-1">
                      <span className="text-[10px] text-slate-500 truncate max-w-[180px]">
                        {r.reversalReason || r.failureReason || 'Settled atomically'}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setActiveReceipt(r);
                            setIsLiveModalOpen(true);
                          }}
                          className="px-2 py-1 bg-white hover:bg-slate-100 border border-slate-200 rounded-lg text-[10px] font-bold text-slate-700 inline-flex items-center gap-1"
                        >
                          <Eye className="w-3 h-3" />
                          <span>Live Monitor</span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Live Execution Modal */}
      <LivePaymentExecutionModal
        isOpen={isLiveModalOpen}
        isSubmitting={isSubmitting}
        receipt={activeReceipt}
        errorMessage={liveError}
        amount={activeReceipt?.amount || parseFloat(amount) || 0}
        paymentMode={activeReceipt?.paymentMode || paymentMode}
        recipient={
          activeReceipt?.merchant?.name ||
          activeReceipt?.receiver?.name ||
          (flowType === 'P2P' ? receiverIdentifier : 'Merchant')
        }
        onReceiptUpdated={(updated) => {
          setActiveReceipt(updated);
          upsertRun(updated, `${flowType} • ${updated.simulatorResponse?.outcome || updated.status}`);
        }}
        onViewOfficialReceipt={(rec) => {
          setIsLiveModalOpen(false);
          setModalReceipt(rec);
          setIsReceiptOpen(true);
        }}
        onClose={() => setIsLiveModalOpen(false)}
      />

      {/* Official Receipt Modal */}
      <ReceiptModal
        isOpen={isReceiptOpen}
        onClose={() => setIsReceiptOpen(false)}
        receipt={modalReceipt}
        onRequestRefund={(paymentId) => router.push(`/refunds?paymentId=${paymentId}`)}
      />
    </div>
  );
}
