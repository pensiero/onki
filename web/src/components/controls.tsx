import { useEffect, useRef, type ReactNode } from 'react';
import { NumberField } from '@base-ui/react/number-field';
import { Select } from '@base-ui/react/select';
import { Switch } from '@base-ui/react/switch';

/** On or off. `busy` while the answer to the last tap is still on its way. */
export function Toggle({ label, on, busy, onChange }: { label: string; on: boolean; busy?: boolean; onChange: (on: boolean) => void }) {
  return (
    <Switch.Root className="switch" aria-label={label} checked={on} disabled={busy} onCheckedChange={(next) => onChange(next)}>
      <Switch.Thumb className="switch__thumb" />
    </Switch.Root>
  );
}

/**
 * A number, with a button on each side: on a phone a step is one tap, not a
 * keyboard over half the screen. Several quick taps are saved once, and what is
 * still waiting is saved when the page is left.
 */
export function Stepper({ label, value, min, max, onSave }: { label: string; value: number; min: number; max: number; onSave: (value: number) => void }) {
  const pending = useRef<{ timer: number; value: number } | null>(null);
  const save = useRef(onSave);
  save.current = onSave;

  const flush = () => {
    if (!pending.current) return;
    clearTimeout(pending.current.timer);
    const { value: next } = pending.current;
    pending.current = null;
    save.current(next);
  };
  useEffect(() => flush, []);

  return (
    <NumberField.Root
      defaultValue={value} min={min} max={max}
      onValueChange={(next) => {
        if (next === null) return;
        if (pending.current) clearTimeout(pending.current.timer);
        pending.current = { value: next, timer: window.setTimeout(flush, 600) };
      }}
    >
      <NumberField.Group className="stepper">
        <NumberField.Decrement className="stepper__button" aria-label={'Fewer: ' + label}><Sign /></NumberField.Decrement>
        <NumberField.Input className="stepper__value" aria-label={label} />
        <NumberField.Increment className="stepper__button" aria-label={'More: ' + label}><Sign plus /></NumberField.Increment>
      </NumberField.Group>
    </NumberField.Root>
  );
}

function Sign({ plus }: { plus?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
      <path d={plus ? 'M3 8h10M8 3v10' : 'M3 8h10'} />
    </svg>
  );
}

export function Choice<T extends string | number>({ label, value, options, onChange }: {
  label: string; value: T; options: { value: T; label: ReactNode }[]; onChange: (value: T) => void;
}) {
  return (
    <Select.Root items={options} value={value} onValueChange={(next) => { if (next !== null) onChange(next as T); }}>
      <Select.Trigger className="choice" aria-label={label}>
        <Select.Value />
        <Select.Icon className="choice__icon">
          <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M5 6.5 8 3.5l3 3M5 9.5l3 3 3-3" />
          </svg>
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner className="choice__place" sideOffset={6} align="end" alignItemWithTrigger={false}>
          <Select.Popup className="choice__list">
            {options.map((option) => (
              <Select.Item key={option.value} value={option.value} className="choice__item">
                <Select.ItemText>{option.label}</Select.ItemText>
                <Select.ItemIndicator className="choice__tick">
                  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="m3.5 8.5 3 3 6-7" />
                  </svg>
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}
