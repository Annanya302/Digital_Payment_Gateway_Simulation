'use client';

import React from 'react';
import { CheckCircle2, Clock } from 'lucide-react';

export interface SimulatorConfig {
  selection: 'APPROVED' | 'TIMEOUT';
}

interface SimulatorControlsProps {
  config: SimulatorConfig;
  onChange: (next: SimulatorConfig) => void;
  disabled?: boolean;
}

export default function SimulatorControls({
  config,
  onChange,
  disabled = false,
}: SimulatorControlsProps) {
  return (
    <fieldset className="space-y-2">
      <legend className="block text-xs font-bold text-slate-700">Payment result</legend>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <button
          type="button"
          aria-pressed={config.selection === 'APPROVED'}
          disabled={disabled}
          onClick={() => onChange({ selection: 'APPROVED' })}
          className={`p-3 rounded-xl border text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
            config.selection === 'APPROVED'
              ? 'border-emerald-500 bg-emerald-50 ring-2 ring-emerald-100'
              : 'border-slate-200 hover:bg-slate-50'
          }`}
        >
          <span className="flex items-center gap-2 text-sm font-bold text-slate-900">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            Normal payment
          </span>
          <span className="block text-xs text-slate-500 mt-1">Process using the selected payment method.</span>
        </button>
        <button
          type="button"
          aria-pressed={config.selection === 'TIMEOUT'}
          disabled={disabled}
          onClick={() => onChange({ selection: 'TIMEOUT' })}
          className={`p-3 rounded-xl border text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
            config.selection === 'TIMEOUT'
              ? 'border-amber-500 bg-amber-50 ring-2 ring-amber-100'
              : 'border-slate-200 hover:bg-slate-50'
          }`}
        >
          <span className="flex items-center gap-2 text-sm font-bold text-slate-900">
            <Clock className="w-4 h-4 text-amber-600" />
            Simulate timeout
          </span>
          <span className="block text-xs text-slate-500 mt-1">Bank does not respond; no balance is debited.</span>
        </button>
      </div>
    </fieldset>
  );
}
