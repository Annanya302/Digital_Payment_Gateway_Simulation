'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, CheckCircle, RefreshCw, XCircle } from 'lucide-react';
import { useAuth } from '../../../lib/auth-context';
import { api } from '../../../lib/api';
import { RefundInboxItem } from '../../../lib/types';

export default function MerchantRefundApprovalsPage() {
  const { user, isLoading } = useAuth();
  const router = useRouter();
  const [refunds, setRefunds] = useState<RefundInboxItem[]>([]);
  const [isLoadingInbox, setIsLoadingInbox] = useState(true);
  const [respondingTo, setRespondingTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const loadInbox = useCallback(async () => {
    setIsLoadingInbox(true);
    setError(null);
    try {
      setRefunds((await api.getRefundInbox()) || []);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Unable to load refund requests.');
    } finally {
      setIsLoadingInbox(false);
    }
  }, []);

  useEffect(() => {
    if (!isLoading && !user) {
      router.replace('/login');
    } else if (user && user.role !== 'merchant') {
      router.replace('/refunds');
    } else if (user) {
      void loadInbox();
    }
  }, [isLoading, user, router, loadInbox]);

  const respond = async (refund: RefundInboxItem, decision: 'approve' | 'reject') => {
    setRespondingTo(refund.refund_id);
    setError(null);
    setMessage(null);
    try {
      if (decision === 'approve') {
        await api.approveRefund(refund.refund_id);
        setMessage(`₹${refund.amount.toFixed(2)} was returned to ${refund.requester_name}.`);
      } else {
        await api.rejectRefund(refund.refund_id);
        setMessage(`The request from ${refund.requester_name} was declined. No money moved.`);
      }
      await loadInbox();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'Unable to update this refund request.');
    } finally {
      setRespondingTo(null);
    }
  };

  if (!user || user.role !== 'merchant') return null;

  return (
    <main className="space-y-6">
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-emerald-700">Merchant Operations</p>
          <h1 className="mt-1 text-2xl font-black tracking-tight text-slate-900">Refund Approval Inbox</h1>
          <p className="mt-1 text-xs text-slate-500">
            Review customer requests. Approving a refund debits your settled merchant balance and returns funds to the original payment source.
          </p>
        </div>
        <button
          type="button"
          onClick={loadInbox}
          disabled={isLoadingInbox}
          className="inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isLoadingInbox ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </header>

      {error && (
        <div className="flex items-center gap-2 rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs text-rose-800">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {message && (
        <div className="flex items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-800">
          <CheckCircle className="h-4 w-4 shrink-0" />
          <span>{message}</span>
        </div>
      )}

      <section className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm">
        {isLoadingInbox ? (
          <div className="py-12 text-center text-xs text-slate-400">Loading refund requests...</div>
        ) : refunds.length === 0 ? (
          <div className="py-12 text-center">
            <CheckCircle className="mx-auto h-9 w-9 text-emerald-500" />
            <h2 className="mt-3 text-sm font-bold text-slate-900">You are all caught up</h2>
            <p className="mt-1 text-xs text-slate-500">New customer refund requests will appear here.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {refunds.map((refund) => (
              <article
                key={refund.refund_id}
                className="flex flex-col gap-4 rounded-2xl border border-slate-200 p-4 lg:flex-row lg:items-center lg:justify-between"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-bold text-slate-900">{refund.requester_name}</h2>
                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-700">
                      Awaiting your decision
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500">
                    ₹{refund.amount.toFixed(2)} · {refund.payment_mode || 'WALLET'} · Payment {refund.payment_reference}
                  </p>
                  <p className="mt-2 text-xs text-slate-700">{refund.reason}</p>
                  <p className="mt-1 text-[11px] text-slate-400">
                    Requested {new Date(refund.created_at).toLocaleString('en-IN')}
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    disabled={respondingTo === refund.refund_id}
                    onClick={() => respond(refund, 'reject')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-4 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    <XCircle className="h-4 w-4" />
                    Decline
                  </button>
                  <button
                    type="button"
                    disabled={respondingTo === refund.refund_id}
                    onClick={() => respond(refund, 'approve')}
                    className="rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {respondingTo === refund.refund_id ? 'Processing...' : 'Approve & Refund'}
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
