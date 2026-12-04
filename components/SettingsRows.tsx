import React from 'react';

// Shared layout primitives for desktop Settings pages: quiet white cards, compact
// switch/control rows with 1-line hints, and temporary highlight when jumped from search.

export const highlightCls = (active: boolean) =>
  active ? 'ring-2 ring-accent/55 bg-accent-soft/40 rounded-xl -mx-2 px-2 transition-colors' : 'transition-colors';

export const SettingsPageHeader: React.FC<{ title: React.ReactNode; desc: React.ReactNode }> = ({ title, desc }) => (
  <div className="mb-5">
    <h2 className="text-xl font-semibold tracking-[-0.015em] text-ink leading-tight">{title}</h2>
    <p className="mt-1 text-xs text-mute">{desc}</p>
  </div>
);

export const SettingsCard: React.FC<{
  title?: React.ReactNode;
  right?: React.ReactNode;
  id?: string;
  highlighted?: boolean;
  className?: string;
  children: React.ReactNode;
}> = ({ title, right, id, highlighted = false, className = '', children }) => (
  <section
    id={id}
    className={`bg-page border border-line rounded-2xl px-5 py-4 scroll-mt-6 ${highlighted ? 'ring-2 ring-accent/55' : ''} ${className}`}
  >
    {(title || right) && (
      <div className="flex items-center justify-between gap-3 mb-2">
        {title && <h3 className="text-xs font-semibold tracking-wider text-mute uppercase">{title}</h3>}
        {right}
      </div>
    )}
    {children}
  </section>
);

export const SettingSwitchRow: React.FC<{
  id?: string;
  label: string;
  hint?: React.ReactNode;
  checked: boolean;
  disabled?: boolean;
  highlighted?: boolean;
  onChange: (checked: boolean) => void;
}> = ({ id, label, hint, checked, disabled = false, highlighted = false, onChange }) => {
  const autoId = React.useId();
  const inputId = id ? `${id}-input` : autoId;
  return (
    <div id={id} className={`flex items-center justify-between gap-4 py-3 first:pt-1 last:pb-1 scroll-mt-10 ${highlightCls(highlighted)}`}>
      <label htmlFor={inputId} className={`min-w-0 flex-1 ${disabled ? 'opacity-50' : 'cursor-pointer'}`}>
        <div className="text-sm font-medium text-ink leading-snug">{label}</div>
        {hint && <p className="mt-0.5 text-xs text-mute leading-relaxed">{hint}</p>}
      </label>
      <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
        <input
          id={inputId}
          type="checkbox"
          aria-label={label}
          checked={checked && !disabled}
          disabled={disabled}
          onChange={e => onChange(e.target.checked)}
          className="peer absolute inset-0 z-10 m-0 h-full w-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
        />
        <span
          aria-hidden
          className="pointer-events-none block h-5 w-9 rounded-full bg-faint transition-colors peer-checked:bg-accent peer-disabled:opacity-40 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent"
        />
        <span
          aria-hidden
          className="pointer-events-none absolute left-[2px] top-[2px] h-4 w-4 rounded-full bg-white shadow-sm transition-transform peer-checked:translate-x-4 peer-disabled:opacity-70"
        />
      </span>
    </div>
  );
};

export const SettingControlRow: React.FC<{
  id?: string;
  label: React.ReactNode;
  hint?: React.ReactNode;
  highlighted?: boolean;
  stacked?: boolean;
  children: React.ReactNode;
}> = ({ id, label, hint, highlighted = false, stacked = false, children }) => (
  <div
    id={id}
    className={`py-3 first:pt-1 last:pb-1 scroll-mt-10 ${stacked ? 'space-y-2.5' : 'flex flex-wrap items-center justify-between gap-x-4 gap-y-2'} ${highlightCls(highlighted)}`}
  >
    <div className="min-w-0 flex-1">
      <div className="text-sm font-medium text-ink leading-snug">{label}</div>
      {hint && <p className="mt-0.5 text-xs text-mute leading-relaxed">{hint}</p>}
    </div>
    <div className="shrink-0 max-w-full">{children}</div>
  </div>
);
