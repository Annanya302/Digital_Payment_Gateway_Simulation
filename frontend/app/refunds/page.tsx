'use client';

import React, { useState, useEffect, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  RotateCcw,
  CheckCircle,
  AlertCircle,
  ArrowRight,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useAuth } from '../../lib/auth-context';
import { api } from '../../lib/api';
import { RefundInboxItem, RefundItem, TransactionItem } from '../../lib/types';

function getRemainingRefundable(
  refunds: RefundItem[],
  paymentId: string,
  originalAmount: number
): number {
  const reserved = refunds
    .filter(
      (refund) =>
        refund.original_payment_id === paymentId &&
        (refund.status === 'SUCCESS' || refund.status === 'PENDING')
    )
    .reduce((sum, refund) => sum + refund.amount, 0);

  return Math.max(0, Math.round((originalAmount - reserved) * 100) / 100);
}

function RefundsContent() {
  const { user, refreshProfile } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();

  const [refunds, setRefunds] = useState<RefundItem[]>([]);
  const [inbox, setInbox] = useState<RefundInboxItem[]>([]);
  const [eligibleTxns, setEligibleTxns] = useState<TransactionItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Refund modal state
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedPaymentId, setSelectedPaymentId] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [selectedRefundableAmount, setSelectedRefundableAmount] = useState(0);
  const [refundReason, setRefundReason] = useState('Duplicate payment / Customer request');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [respondingTo, setRespondingTo] = useState<string | null>(null);

  useEffect(() => {
    if (user?.role === 'merchant') {
      router.replace('/merchant/refunds');
    } else if (user?.role === 'customer') {
      loadData();
    }
  }, [user, router]);

  useEffect(() => {
    const qPaymentId = searchParams.get('paymentId');
    if (qPaymentId) {
      setSelectedPaymentId(qPaymentId);
      setIsModalOpen(true);
    }
  }, [searchParams]);

  useEffect(() => {
    if (!selectedPaymentId) return;
    const payment = eligibleTxns.find((transaction) => transaction.payment_id === selectedPaymentId);
    if (!payment) return;

    const remaining = getRemainingRefundable(refunds, payment.payment_id, payment.amount);
    setSelectedRefundableAmount(remaining);
    setRefundAmount((current) => current || String(remaining));
  }, [selectedPaymentId, eligibleTxns, refunds]);

  const loadData = async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const [refundData, txnData, inboxData] = await Promise.all([
        api.getRefunds(),
        api.getTransactions({ status: 'SUCCESS', type: 'DEBIT', limit: 20 }),
        api.getRefundInbox(),
      ]);
      setRefunds(refundData || []);
      setEligibleTxns(txnData.transactions || []);
      setInbox(inboxData || []);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load refund information.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleOpenRefundModal = (paymentId: string, amount: number) => {
    setSelectedPaymentId(paymentId);
    setSelectedRefundableAmount(amount);
    setRefundAmount(String(amount));
    setIsModalOpen(true);
    setMessage(null);
  };

  const handleSubmitRefund = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    setMessage(null);

    try {
      const amt = parseFloat(refundAmount);
      const result = await api.requestRefund({
        paymentId: selectedPaymentId,
        reason: refundReason,
        amount: isNaN(amt) ? undefined : amt,
      });

      await loadData();
      setIsModalOpen(false);
      setMessage({
        text: `Your ₹${result?.refund?.amount?.toFixed(2) ?? refundAmount} refund request was sent to the recipient. No money moves until they approve it.`,
        type: 'success',
      });
    } catch (err: any) {
      setMessage({
        text: err.message || 'Refund request was rejected',
        type: 'error',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRefundDecision = async (refund: RefundInboxItem, decision: 'approve' | 'reject') => {
    setRespondingTo(refund.refund_id);
    setMessage(null);
    try {
      if (decision === 'approve') {
        await api.approveRefund(refund.refund_id);
        await refreshProfile();
        setMessage({ text: 'Refund approved and returned to the original payment source.', type: 'success' });
      } else {
        await api.rejectRefund(refund.refund_id);
        setMessage({ text: 'Refund request declined. No money was moved.', type: 'success' });
      }
      await loadData();
    } catch (err) {
      setMessage({
        text: err instanceof Error ? err.message : 'Unable to update the refund request.',
        type: 'error',
      });
    } finally {
      setRespondingTo(null);
    }
  };

  if (!user || user.role !== 'customer') return null;

  const refundableTxns = eligibleTxns
    .map((transaction) => ({
      ...transaction,
      remainingRefundable: getRemainingRefundable(refunds, transaction.payment_id, transaction.amount),
    }))
    .filter((transaction) => transaction.remainingRefundable > 0);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-black text-slate-900 tracking-tight">Refund Center</h1>
        <p className="text-xs text-slate-500 mt-1">
          Initiate and monitor refunds for eligible successful transactions
        </p>
      </div>

      {loadError && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
          <span>{loadError}</span>
          <button
            type="button"
            onClick={loadData}
            className="shrink-0 px-3 py-2 rounded-xl bg-white border border-rose-200 font-bold hover:bg-rose-100"
          >
            Try again
          </button>
        </div>
      )}

      {message && (
        <div
          className={`p-4 rounded-2xl text-xs font-medium flex items-center gap-2 ${
            message.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
              : 'bg-rose-50 text-rose-800 border border-rose-200'
          }`}
        >
          {message.type === 'success' ? (
            <CheckCircle className="w-5 h-5 text-emerald-600 shrink-0" />
          ) : (
            <AlertCircle className="w-5 h-5 text-rose-600 shrink-0" />
          )}
          <span>{message.text}</span>
        </div>
      )}

      {inbox.length > 0 && (
        <section className="bg-white rounded-3xl border border-amber-200 shadow-sm p-6">
          <div className="mb-4">
            <h2 className="text-base font-bold text-slate-900">Refund Requests for You</h2>
            <p className="text-xs text-slate-500 mt-1">Review requests for payments you received. Approving returns the money from your account to the sender.</p>
          </div>
          <div className="space-y-3">
            {inbox.map((refund) => (
              <div key={refund.refund_id} className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 rounded-2xl border border-slate-200 p-4">
                <div>
                  <p className="text-sm font-bold text-slate-900">
                    {refund.requester_name} requests ₹{refund.amount.toFixed(2)}
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Payment {refund.payment_reference} · {refund.payment_mode || 'WALLET'}
                  </p>
                  <p className="mt-1 text-xs text-slate-600">{refund.reason}</p>
                </div>
                <div className="flex gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={respondingTo === refund.refund_id}
                    onClick={() => handleRefundDecision(refund, 'reject')}
                    className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Decline
                  </button>
                  <button
                    type="button"
                    disabled={respondingTo === refund.refund_id}
                    onClick={() => handleRefundDecision(refund, 'approve')}
                    className="px-4 py-2 rounded-xl bg-emerald-600 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {respondingTo === refund.refund_id ? 'Updating...' : 'Approve & Refund'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Eligible Payments Table */}
      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6">
        <h2 className="text-base font-bold text-slate-900 mb-1">Eligible Successful Transactions</h2>
        <p className="text-xs text-slate-500 mb-4">
          Select any recent successful payment to request a full or partial refund
        </p>

        {isLoading ? (
          <div className="py-10 text-center text-xs text-slate-400">Loading eligible transactions...</div>
        ) : loadError ? (
          <div className="py-8 text-center text-xs text-slate-400">Retry loading to view eligible payments.</div>
        ) : refundableTxns.length === 0 ? (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 py-4 px-2">
            <div className="flex items-center gap-3 text-left">
              <div className="w-11 h-11 shrink-0 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
                <RotateCcw className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">No eligible payments yet</h3>
                <p className="mt-1 text-xs text-slate-500 max-w-md">
                  Successful payments appear here with their refundable balance. Make a card or wallet purchase to get started.
                </p>
              </div>
            </div>
            <Link
              href="/merchant"
              className="inline-flex shrink-0 items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-indigo-600 text-white text-xs font-bold hover:bg-indigo-700"
            >
              Pay a merchant
              <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-100 text-slate-400 font-semibold uppercase tracking-wider text-[10px]">
                  <th className="py-3 px-3">Reference</th>
                  <th className="py-3 px-3">Paid To</th>
                  <th className="py-3 px-3">Mode</th>
                  <th className="py-3 px-3">Original Amount</th>
                  <th className="py-3 px-3">Remaining Refundable</th>
                  <th className="py-3 px-3">Date</th>
                  <th className="py-3 px-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {refundableTxns.map((t) => (
                  <tr key={t.transaction_id} className="hover:bg-slate-50">
                    <td className="py-3 px-3 font-mono font-bold text-slate-800">{t.reference_id}</td>
                    <td className="py-3 px-3 font-medium text-slate-800">{t.counterparty || 'Recipient'}</td>
                    <td className="py-3 px-3 uppercase text-slate-500 font-semibold text-[11px]">
                      {t.paymentMode || 'WALLET'}
                    </td>
                    <td className="py-3 px-3 font-bold text-slate-900">₹{t.amount.toFixed(2)}</td>
                    <td className="py-3 px-3 font-bold text-indigo-700">
                      ₹{t.remainingRefundable.toFixed(2)}
                    </td>
                    <td className="py-3 px-3 text-slate-500 text-[11px]">
                      {new Date(t.created_at).toLocaleDateString('en-IN')}
                    </td>
                    <td className="py-3 px-3 text-right">
                      <button
                        onClick={() => handleOpenRefundModal(t.payment_id, t.remainingRefundable)}
                        className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold text-[11px] rounded-lg transition-colors inline-flex items-center gap-1"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Request Refund</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Processed Refunds History */}
      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6">
        <h2 className="text-base font-bold text-slate-900 mb-1">Processed Refunds Ledger</h2>
        <p className="text-xs text-slate-500 mb-4">History of all requested and completed refund records</p>

        {refunds.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">
            No refunds processed on your account yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-100 text-slate-400 font-semibold uppercase tracking-wider text-[10px]">
                  <th className="py-3 px-3">Refund Ref</th>
                  <th className="py-3 px-3">Amount</th>
                  <th className="py-3 px-3">Refund Method</th>
                  <th className="py-3 px-3">Reason</th>
                  <th className="py-3 px-3">Status</th>
                  <th className="py-3 px-3">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {refunds.map((r) => (
                  <tr key={r.refund_id} className="hover:bg-slate-50">
                    <td className="py-3 px-3 font-mono font-bold text-slate-800">{r.reference_id}</td>
                    <td className={`py-3 px-3 font-bold ${r.status === 'SUCCESS' ? 'text-emerald-600' : 'text-slate-700'}`}>
                      {r.status === 'SUCCESS' ? '+' : ''}₹{r.amount.toFixed(2)}
                    </td>
                    <td className="py-3 px-3 uppercase text-slate-500 font-semibold text-[11px]">
                      {r.payment_mode || '—'}
                    </td>
                    <td className="py-3 px-3 text-slate-600">{r.reason}</td>
                    <td className="py-3 px-3">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        r.status === 'SUCCESS'
                          ? 'bg-emerald-50 text-emerald-700'
                          : r.status === 'PENDING'
                            ? 'bg-amber-50 text-amber-700'
                            : 'bg-slate-100 text-slate-600'
                      }`}>
                        {r.status}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-slate-500 text-[11px]">
                      {new Date(r.created_at).toLocaleString('en-IN', {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Refund Request Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl shadow-2xl max-w-sm w-full p-6 relative border border-slate-100">
            <button
              onClick={() => setIsModalOpen(false)}
              className="absolute top-4 right-4 p-1.5 text-slate-400 hover:text-slate-600 rounded-full hover:bg-slate-100"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="text-center mb-4">
              <div className="w-12 h-12 bg-rose-50 text-rose-600 rounded-2xl flex items-center justify-center mx-auto mb-3">
                <RotateCcw className="w-6 h-6" />
              </div>
              <h3 className="text-lg font-bold text-slate-900">Request Refund</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                The recipient must approve this request before funds are returned to your original payment source.
              </p>
            </div>

            <form onSubmit={handleSubmitRefund} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Refund Amount (₹)
                </label>
                <input
                  type="number"
                  min="1"
                  max={selectedRefundableAmount}
                  step="0.01"
                  required
                  value={refundAmount}
                  onChange={(e) => setRefundAmount(e.target.value)}
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-200 text-base font-bold focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Reason for Refund
                </label>
                <select
                  value={refundReason}
                  onChange={(e) => setRefundReason(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                >
                  <option value="Duplicate payment / Customer request">Duplicate payment / Customer request</option>
                  <option value="Defective or non-delivered merchandise">Defective or non-delivered merchandise</option>
                  <option value="Order cancellation before delivery">Order cancellation before delivery</option>
                  <option value="Incorrect amount billed">Incorrect amount billed</option>
                </select>
              </div>

              <div className="p-3 bg-amber-50 rounded-xl border border-amber-200 text-[11px] text-amber-900 flex items-start gap-2">
                <ShieldCheck className="w-4 h-4 shrink-0 text-amber-700 mt-0.5" />
                <span>
                  Pending requests reserve their amount. No money moves until the recipient approves.
                </span>
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full py-3 bg-rose-600 hover:bg-rose-700 text-white font-bold text-sm rounded-xl shadow-md transition-colors"
              >
                {isSubmitting ? 'Sending Request...' : 'Send Refund Request'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default function RefundsPage() {
  return (
    <Suspense fallback={<div className="py-20 text-center text-xs text-slate-400">Loading Refund Center...</div>}>
      <RefundsContent />
    </Suspense>
  );
}
