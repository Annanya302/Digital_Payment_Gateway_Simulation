'use client';

import React, { useState, useEffect, useRef } from 'react';
import {
  ShieldCheck,
  Cpu,
  Landmark,
  CheckCircle2,
  XCircle,
  Clock,
  Terminal,
  Activity,
  RotateCcw,
  ExternalLink,
  ServerOff,
  Loader2,
  AlertTriangle,
} from 'lucide-react';
import { PaymentReceipt } from '../lib/types';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth-context';

interface LivePaymentExecutionModalProps {
  isOpen: boolean;
  isSubmitting: boolean;
  receipt: PaymentReceipt | null;
  errorMessage?: string | null;
  amount: number;
  paymentMode: string;
  recipient: string;
  onReceiptUpdated: (updated: PaymentReceipt) => void;
  onViewOfficialReceipt: (receipt: PaymentReceipt) => void;
  onClose: () => void;
}

export default function LivePaymentExecutionModal({
  isOpen,
  isSubmitting,
  receipt,
  errorMessage,
  amount,
  paymentMode,
  recipient,
  onReceiptUpdated,
  onViewOfficialReceipt,
  onClose,
}: LivePaymentExecutionModalProps) {
  const { wallet, refreshProfile } = useAuth();
  const [countdownMs, setCountdownMs] = useState<number>(0);
  const [totalHoldMs, setTotalHoldMs] = useState<number>(5500);
  const [logs, setLogs] = useState<string[]>([]);
  const [isForcingRollback, setIsForcingRollback] = useState(false);
  const terminalEndRef = useRef<HTMLDivElement>(null);
  const lastStatusRef = useRef<string | null>(null);
  const lastMidDetailRef = useRef<string | null>(null);

  const appendLog = (msg: string) => {
    const now = new Date();
    const ts = `${now.toTimeString().split(' ')[0]}.${String(now.getMilliseconds()).padStart(3, '0')}`;
    setLogs((prev) => [...prev, `[${ts}] ${msg}`]);
  };

  useEffect(() => {
    terminalEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

  // Reset logs when modal opens fresh
  useEffect(() => {
    if (!isOpen) {
      setLogs([]);
      setCountdownMs(0);
      lastStatusRef.current = null;
      lastMidDetailRef.current = null;
      return;
    }
    if (isSubmitting && !receipt) {
      lastStatusRef.current = 'SUBMITTING';
      setLogs([
        `[${new Date().toTimeString().split(' ')[0]}] INIT: Dispatching ₹${amount.toLocaleString('en-IN')} via ${paymentMode} to ${recipient}...`,
        `[${new Date().toTimeString().split(' ')[0]}] AUTH: Verifying cryptographic PIN & idempotency lock...`,
        `[${new Date().toTimeString().split(' ')[0]}] SWITCH: Routing packet across banking rails...`,
      ]);
    }
  }, [isOpen, isSubmitting, amount, paymentMode, recipient]);

  // Append real-time logs when receipt state changes
  useEffect(() => {
    if (!isOpen || !receipt) return;

    if (receipt.status === 'PENDING' && lastStatusRef.current !== 'PENDING') {
      lastStatusRef.current = 'PENDING';
      const eta = receipt.rollbackEtaMs || 5500;
      setTotalHoldMs(eta);
      setCountdownMs(eta);
      appendLog(`DEBIT: ₹${receipt.amount.toFixed(2)} debited from source & locked in clearing escrow (${receipt.simulatorResponse?.authCode || 'HOLD'}).`);
      appendLog(`STUCK [RC=09]: Beneficiary bank switch (${receipt.receiver?.bankCode || receipt.merchant?.bankCode || 'CLEARING'}) stalled — Status: PENDING.`);
      appendLog(`MONITOR: Polling switch ACK... Saga Auto-Rollback armed (${(eta / 1000).toFixed(1)}s).`);
    } else if (receipt.status === 'REVERSED' && lastStatusRef.current !== 'REVERSED') {
      lastStatusRef.current = 'REVERSED';
      setCountdownMs(0);
      appendLog(`TIMEOUT: Beneficiary credit failed to acknowledge within clearing window.`);
      appendLog(`SAGA ROLLBACK: Executing compensating credit (+₹${receipt.amount.toFixed(2)}) back to sender...`);
      appendLog(`RESTORED: Payment ${receipt.referenceId} marked REVERSED • REV-${receipt.referenceId} committed.`);
      void refreshProfile();
    } else if (receipt.status === 'SUCCESS' && lastStatusRef.current !== 'SUCCESS') {
      lastStatusRef.current = 'SUCCESS';
      appendLog(`SWITCH [RC=00]: Approved (${receipt.simulatorResponse?.authCode}) in ${receipt.simulatorResponse?.latencyMs || 250}ms.`);
      appendLog(`LEDGER: Atomic double-entry settled. Ref: ${receipt.referenceId}`);
      void refreshProfile();
    } else if (receipt.status === 'FAILED' && lastStatusRef.current !== 'FAILED') {
      lastStatusRef.current = 'FAILED';
      appendLog(`SWITCH [RC=${receipt.simulatorResponse?.responseCode || '51'}]: ${receipt.failureReason || 'Payment failed'}`);
      appendLog(`SAFEGUARD: Zero funds deducted from sender account.`);
    }

    // Track mid-flight stage 10 updates from backend
    const stage10 = receipt.pipelineStages?.find((s) => s.stageNumber === 10);
    if (receipt.status === 'PENDING' && stage10 && stage10.detail !== lastMidDetailRef.current) {
      if (lastMidDetailRef.current !== null) {
        appendLog(`POLL: ${stage10.detail}`);
      }
      lastMidDetailRef.current = stage10.detail;
    }
  }, [isOpen, receipt]);

  // Real-time polling while status is PENDING
  useEffect(() => {
    if (!isOpen || !receipt || receipt.status !== 'PENDING') return;

    const pollInterval = setInterval(async () => {
      try {
        const latest = await api.getPaymentDetails(receipt.paymentId);
        if (latest) {
          onReceiptUpdated(latest);
        }
      } catch (err) {
        console.error('Polling payment status failed:', err);
      }
    }, 450);

    return () => clearInterval(pollInterval);
  }, [isOpen, receipt?.paymentId, receipt?.status]);

  // Smooth countdown ticker while PENDING
  useEffect(() => {
    if (!isOpen || !receipt || receipt.status !== 'PENDING') return;

    const targetTime = receipt.rollbackAt
      ? new Date(receipt.rollbackAt).getTime()
      : Date.now() + (receipt.rollbackEtaMs || 5500);

    const tick = setInterval(() => {
      const remaining = Math.max(0, targetTime - Date.now());
      setCountdownMs(remaining);
    }, 100);

    return () => clearInterval(tick);
  }, [isOpen, receipt?.paymentId, receipt?.status, receipt?.rollbackAt]);

  const handleForceRollback = async () => {
    if (!receipt || receipt.status !== 'PENDING' || isForcingRollback) return;
    setIsForcingRollback(true);
    appendLog('MANUAL: User requested immediate rollback of stuck pending payment...');
    try {
      const updated = await api.reversePayment(receipt.paymentId, 'User triggered immediate rollback while pending');
      onReceiptUpdated(updated);
      await refreshProfile();
    } catch (err: any) {
      appendLog(`ERROR: ${err.message || 'Rollback failed'}`);
    } finally {
      setIsForcingRollback(false);
    }
  };

  if (!isOpen) return null;

  const status = receipt?.status;
  const isPending = status === 'PENDING';
  const isReversed = status === 'REVERSED';
  const isSuccess = status === 'SUCCESS';
  const isFailed = status === 'FAILED' || Boolean(errorMessage && !receipt);
  const isBusy = isSubmitting || isPending;

  const progressPct =
    isPending && totalHoldMs > 0
      ? Math.min(100, Math.max(5, ((totalHoldMs - countdownMs) / totalHoldMs) * 100))
      : 100;

  // Map 4 visual macro nodes from real backend state
  const nodeStates = [
    {
      id: 1,
      title: 'Auth & Validation',
      sub: 'PIN & Limits',
      icon: ShieldCheck,
      state: isSubmitting ? 'active' : errorMessage && !receipt ? 'failed' : 'completed',
    },
    {
      id: 2,
      title: 'Gateway Router',
      sub: receipt?.transferType === 'INTRA_BANK' ? 'Intra-Bank Rail' : 'Inter-Bank Switch',
      icon: Cpu,
      state: isSubmitting ? 'active' : receipt ? 'completed' : 'pending',
    },
    {
      id: 3,
      title: 'Bank / UPI Clearing',
      sub: receipt?.simulatorResponse?.simulatedGateway || 'ISO-8583 / NPCI',
      icon: Landmark,
      state: isSubmitting
        ? 'pending'
        : isPending
        ? 'stuck'
        : isReversed
        ? 'rolledback'
        : isFailed
        ? receipt?.simulatorResponse?.outcome === 'TIMEOUT'
          ? 'timeout'
          : 'failed'
        : 'completed',
    },
    {
      id: 4,
      title: isReversed ? 'Saga Rollback' : isPending ? 'Escrow Hold' : 'Ledger Commit',
      sub: isReversed ? 'Funds Restored' : isPending ? 'Awaiting ACK' : 'Double-Entry WAL',
      icon: isReversed ? RotateCcw : CheckCircle2,
      state: isSubmitting
        ? 'pending'
        : isPending
        ? 'pending'
        : isReversed
        ? 'rolledback'
        : isSuccess
        ? 'completed'
        : 'skipped',
    },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in no-print">
      <div className="bg-white border border-slate-200 rounded-3xl max-w-3xl w-full shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800">
          <div className="flex items-center gap-3">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center border ${
                isPending
                  ? 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                  : isReversed
                  ? 'bg-purple-500/20 border-purple-400/50 text-purple-300'
                  : isFailed
                  ? 'bg-rose-500/20 border-rose-400/50 text-rose-300'
                  : 'bg-indigo-500/20 border-indigo-400/40 text-indigo-300'
              }`}
            >
              {isPending ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : (
                <Activity className="w-5 h-5" />
              )}
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm font-bold tracking-tight">Real-Time Payment Switch Monitor</h3>
                <span
                  className={`text-[10px] font-mono px-2 py-0.5 rounded-full font-bold border ${
                    isPending
                      ? 'bg-amber-500/20 text-amber-300 border-amber-400/40 animate-pulse'
                      : isReversed
                      ? 'bg-purple-500/20 text-purple-300 border-purple-400/40'
                      : isSuccess
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40'
                      : isFailed
                      ? 'bg-rose-500/20 text-rose-300 border-rose-400/40'
                      : 'bg-indigo-500/20 text-indigo-300 border-indigo-400/40'
                  }`}
                >
                  {isSubmitting ? 'PROCESSING' : status || 'PROCESSING'}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 font-mono">
                ₹{amount.toLocaleString('en-IN')} • {paymentMode} • To: {recipient}
                {wallet ? ` • Wallet: ₹${wallet.balance.toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : ''}
              </p>
            </div>
          </div>

          {!isSubmitting && (
            <button
              onClick={onClose}
              className="text-slate-300 hover:text-white text-xs font-mono px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 transition-colors"
            >
              {isPending ? 'Run in Background' : 'Close'}
            </button>
          )}
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto space-y-5">
          {/* 4-Node Real-Time Rail Visualization */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {nodeStates.map((node) => {
              const Icon = node.icon;
              return (
                <div
                  key={node.id}
                  className={`p-3.5 rounded-2xl border transition-all duration-300 flex flex-col justify-between ${
                    node.state === 'active'
                      ? 'bg-indigo-50 border-indigo-400 ring-2 ring-indigo-200'
                      : node.state === 'stuck'
                      ? 'bg-amber-50 border-amber-400 ring-2 ring-amber-200 animate-pulse'
                      : node.state === 'rolledback'
                      ? 'bg-purple-50 border-purple-400 ring-2 ring-purple-200'
                      : node.state === 'completed'
                      ? 'bg-emerald-50 border-emerald-300'
                      : node.state === 'timeout'
                      ? 'bg-amber-50 border-amber-300'
                      : node.state === 'failed'
                      ? 'bg-rose-50 border-rose-300'
                      : 'bg-slate-50 border-slate-200 opacity-60'
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[10px] font-mono font-bold text-slate-400">NODE 0{node.id}</span>
                    <div
                      className={`w-7 h-7 rounded-lg flex items-center justify-center ${
                        node.state === 'active'
                          ? 'bg-indigo-600 text-white'
                          : node.state === 'stuck'
                          ? 'bg-amber-500 text-white'
                          : node.state === 'rolledback'
                          ? 'bg-purple-600 text-white'
                          : node.state === 'completed'
                          ? 'bg-emerald-600 text-white'
                          : node.state === 'failed'
                          ? 'bg-rose-600 text-white'
                          : node.state === 'timeout'
                          ? 'bg-amber-600 text-white'
                          : 'bg-slate-200 text-slate-500'
                      }`}
                    >
                      {node.state === 'stuck' ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Icon className="w-4 h-4" />
                      )}
                    </div>
                  </div>
                  <div>
                    <h4 className="text-xs font-bold text-slate-900">{node.title}</h4>
                    <p className="text-[10px] text-slate-500 truncate">{node.sub}</p>
                  </div>
                </div>
              );
            })}
          </div>

          {/* LIVE STUCK / PENDING BANNER WITH COUNTDOWN */}
          {isPending && receipt && (
            <div className="p-5 rounded-3xl bg-gradient-to-r from-amber-50 via-orange-50 to-amber-100/60 border-2 border-amber-400 shadow-lg space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-center gap-3.5">
                  <div className="relative flex items-center justify-center shrink-0">
                    <span className="absolute inline-flex h-12 w-12 rounded-2xl bg-amber-400 opacity-40 animate-ping" />
                    <div className="relative w-12 h-12 rounded-2xl bg-amber-500 text-white flex items-center justify-center shadow-md">
                      <Loader2 className="w-6 h-6 animate-spin" />
                    </div>
                  </div>
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-600 text-white">
                        Processing • Pending
                      </span>
                      <span className="text-xs font-mono font-bold text-amber-900">
                        Escrow Hold: ₹{receipt.amount.toFixed(2)} debited
                      </span>
                    </div>
                    <h4 className="text-base font-black text-amber-950 mt-1">
                      Payment Stuck in Clearing — Awaiting Bank Confirmation
                    </h4>
                    <p className="text-xs text-amber-800">
                      {receipt.failureReason || 'Beneficiary switch has not acknowledged credit. Monitoring for auto-rollback...'}
                    </p>
                  </div>
                </div>

                <div className="text-left sm:text-right shrink-0">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-amber-700">
                    Auto-Rollback In
                  </div>
                  <div className="text-2xl font-black font-mono text-amber-950">
                    {(countdownMs / 1000).toFixed(1)}s
                  </div>
                </div>
              </div>

              {/* Countdown Progress Bar */}
              <div className="space-y-1.5">
                <div className="w-full h-2.5 bg-amber-200/80 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-amber-500 to-orange-600 rounded-full transition-all duration-100"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-amber-800 font-medium">
                  <span>Polling switch status in real time...</span>
                  <button
                    type="button"
                    onClick={handleForceRollback}
                    disabled={isForcingRollback}
                    className="px-3 py-1 bg-white hover:bg-amber-100 text-amber-900 border border-amber-300 rounded-xl font-bold text-[11px] transition-colors disabled:opacity-50"
                  >
                    {isForcingRollback ? 'Rolling Back...' : 'Trigger Rollback Now'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* LIVE AUTO-ROLLBACK COMPLETED BANNER */}
          {isReversed && receipt && (
            <div className="p-5 rounded-3xl bg-gradient-to-r from-purple-50 via-indigo-50 to-emerald-50 border-2 border-purple-400 shadow-lg flex flex-col sm:flex-row items-center justify-between gap-4 animate-fade-in">
              <div className="flex items-center gap-4">
                <div className="relative flex items-center justify-center shrink-0">
                  <span className="absolute inline-flex h-12 w-12 rounded-2xl bg-purple-400 opacity-30 animate-ping" />
                  <div className="relative w-12 h-12 rounded-2xl bg-gradient-to-br from-purple-600 to-indigo-600 text-white flex items-center justify-center shadow-lg">
                    <RotateCcw className="w-6 h-6" />
                  </div>
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-purple-600 text-white">
                      Rolled Back • Reversed
                    </span>
                    <span className="text-xs font-mono text-emerald-700 font-bold">
                      +₹{receipt.amount.toFixed(2)} Restored to Account
                    </span>
                  </div>
                  <h4 className="text-base font-black text-slate-900 mt-1">
                    Automatic Saga Rollback Completed Safely
                  </h4>
                  <p className="text-xs text-slate-600">
                    {receipt.reversalReason || 'Stuck clearing hold was safely reversed and your balance has been restored.'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => onViewOfficialReceipt(receipt)}
                className="px-4 py-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-2xl text-xs font-bold shadow-md flex items-center gap-2 shrink-0"
              >
                <span>View Reversal Receipt</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* SUCCESS BANNER */}
          {isSuccess && receipt && (
            <div className="p-5 rounded-3xl bg-gradient-to-r from-emerald-50 to-teal-50 border-2 border-emerald-400 shadow-lg flex flex-col sm:flex-row items-center justify-between gap-4 animate-fade-in">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-2xl bg-emerald-600 text-white flex items-center justify-center shadow-lg shrink-0">
                  <CheckCircle2 className="w-7 h-7" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-emerald-600 text-white">
                      Settled 00
                    </span>
                    <span className="text-xs font-mono text-emerald-800 font-semibold">
                      {receipt.simulatorResponse?.authCode}
                    </span>
                  </div>
                  <h4 className="text-base font-black text-emerald-950 mt-1">Payment Settled Successfully!</h4>
                  <p className="text-xs text-emerald-800">
                    ₹{receipt.amount.toLocaleString('en-IN')} settled to <strong>{recipient}</strong>
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => onViewOfficialReceipt(receipt)}
                className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-2xl text-xs font-bold shadow-md flex items-center gap-2 shrink-0"
              >
                <span>View Official Receipt</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* FAILED BANNER */}
          {isFailed && (
            <div className="p-5 rounded-3xl bg-gradient-to-r from-rose-50 to-red-50 border-2 border-rose-400 shadow-lg flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-2xl bg-rose-600 text-white flex items-center justify-center shadow-lg shrink-0">
                  {receipt?.simulatorResponse?.outcome === 'BANK_UNAVAILABLE' ? (
                    <ServerOff className="w-6 h-6" />
                  ) : receipt?.simulatorResponse?.outcome === 'TIMEOUT' ? (
                    <Clock className="w-6 h-6" />
                  ) : (
                    <XCircle className="w-6 h-6" />
                  )}
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-rose-600 text-white">
                      {receipt?.simulatorResponse?.outcome || 'FAILED'} (RC {receipt?.simulatorResponse?.responseCode || '51'})
                    </span>
                    <span className="text-xs font-mono text-rose-800 font-semibold">Zero Funds Deducted</span>
                  </div>
                  <h4 className="text-base font-black text-rose-950 mt-1">
                    Payment Did Not Complete
                  </h4>
                  <p className="text-xs text-rose-800">
                    {receipt?.failureReason || errorMessage || 'Transaction failed at simulated switch.'}
                  </p>
                </div>
              </div>

              {receipt && (
                <button
                  type="button"
                  onClick={() => onViewOfficialReceipt(receipt)}
                  className="px-4 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-2xl text-xs font-bold shadow-md flex items-center gap-2 shrink-0"
                >
                  <span>Inspect Receipt</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}

          {/* Live Telemetry Console */}
          <div className="bg-slate-950 rounded-2xl border border-slate-800 p-4 font-mono text-[11px]">
            <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-800 text-slate-400 text-[10px]">
              <div className="flex items-center gap-2">
                <Terminal className="w-3.5 h-3.5 text-indigo-400" />
                <span className="font-bold text-slate-300">LIVE SWITCH TELEMETRY STREAM</span>
              </div>
              <span className="text-emerald-400 flex items-center gap-1.5">
                <span className={`w-2 h-2 rounded-full ${isBusy ? 'bg-amber-400 animate-ping' : 'bg-emerald-400'}`} />
                <span>{isBusy ? 'Live Polling' : 'Stream Complete'}</span>
              </span>
            </div>
            <div className="h-32 overflow-y-auto telemetry-scroll space-y-1 text-slate-300 pr-1">
              {logs.map((log, i) => (
                <div
                  key={i}
                  className={
                    log.includes('RESTORED') || log.includes('SWITCH [RC=00]')
                      ? 'text-emerald-400 font-semibold'
                      : log.includes('SAGA ROLLBACK')
                      ? 'text-purple-400 font-semibold'
                      : log.includes('STUCK') || log.includes('TIMEOUT') || log.includes('POLL:')
                      ? 'text-amber-400'
                      : log.includes('SWITCH [RC=') || log.includes('ERROR')
                      ? 'text-rose-400'
                      : 'text-slate-300'
                  }
                >
                  {log}
                </div>
              ))}
              <div ref={terminalEndRef} />
            </div>
          </div>

          {/* Real 11-Stage Backend Pipeline Trace */}
          {receipt?.pipelineStages && receipt.pipelineStages.length > 0 && (
            <div className="border border-slate-200 rounded-2xl p-4 bg-slate-50">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-indigo-600" />
                  <span>Live 11-Stage Pipeline State ({receipt.referenceId})</span>
                </span>
                <span className="text-[10px] font-mono text-slate-500">Backend Authoritative</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto pr-1">
                {receipt.pipelineStages.map((st) => (
                  <div
                    key={st.stageNumber}
                    className={`p-2 rounded-xl border text-[11px] flex items-start gap-2 ${
                      st.status === 'SUCCESS'
                        ? 'bg-emerald-50/60 border-emerald-200'
                        : st.status === 'PENDING'
                        ? 'bg-amber-50 border-amber-300 animate-pulse'
                        : st.status === 'FAILED'
                        ? 'bg-rose-50 border-rose-200'
                        : 'bg-white border-slate-200 opacity-60'
                    }`}
                  >
                    <span
                      className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 ${
                        st.status === 'SUCCESS'
                          ? 'bg-emerald-600 text-white'
                          : st.status === 'PENDING'
                          ? 'bg-amber-500 text-white'
                          : st.status === 'FAILED'
                          ? 'bg-rose-600 text-white'
                          : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {st.stageNumber}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-bold text-slate-800 truncate">{st.stageName}</span>
                        <span className="text-[9px] font-mono font-bold uppercase text-slate-600">
                          {st.status}
                        </span>
                      </div>
                      <p className="text-[10px] text-slate-500 truncate" title={st.detail}>
                        {st.detail}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-[11px] text-slate-500">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-indigo-500" />
            <span>PaySim Real-Time Saga &amp; Switch Simulator</span>
          </span>
          {!isSubmitting && (
            <button onClick={onClose} className="text-indigo-600 font-bold hover:underline">
              {isPending ? 'Continue in Background' : 'Done'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
