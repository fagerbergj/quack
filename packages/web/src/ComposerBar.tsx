import type { ReactNode } from 'react';
import { VoiceButton, type VoiceInput } from './VoiceInput.tsx';

/** Resting 48px desktop / 52px mobile composer pill shared by SessionComposer and Home. */
export const COMPOSER_PILL = 'focus-ring flex items-end gap-0.5 rounded-[26px] bg-surface p-1.5 shadow-float ring-1 ring-line-strong transition';

/** Auto-growing composer input sized to vertically center a single line beside the action buttons. */
export const COMPOSER_TEXTAREA = 'composer-grow max-h-[200px] min-h-[40px] min-w-0 flex-1 resize-none border-0 bg-transparent px-1 py-[9px] text-[15px] leading-[22px] outline-none placeholder:text-muted lg:min-h-[36px] lg:py-[7px]';

const PRIMARY_BTN = 'focus-ring grid h-10 w-10 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink transition hover:bg-ink-2 disabled:cursor-not-allowed disabled:opacity-45 lg:h-9 lg:w-9';

/** Right-hand action slot: swaps Stop, Mic, and Send cleanly without crowding narrow viewports. */
export function ComposerActions({ empty, voice, disabled = false, sending = false, busy = false, stopping = false, stopTitle, onStop }: {
  empty: boolean; voice: VoiceInput; disabled?: boolean; sending?: boolean;
  busy?: boolean; stopping?: boolean; stopTitle?: string; onStop?: () => void;
}) {
  if (voice.status !== 'idle') return <VoiceButton voice={voice} disabled={disabled} />;
  if (busy && empty && onStop) {
    return (
      <button type="button" onClick={onStop} disabled={disabled || stopping} aria-busy={stopping} aria-label="Stop" title={stopTitle} className={PRIMARY_BTN}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" /></svg>
      </button>
    );
  }
  if (empty && voice.available) return <VoiceButton voice={voice} disabled={disabled} />;
  return (
    <div className="flex flex-none items-center gap-0.5">
      {!empty && voice.available && <VoiceButton voice={voice} disabled={disabled} secondary />}
      <button type="submit" disabled={disabled || empty || sending} aria-label="Send" className={PRIMARY_BTN}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" /></svg>
      </button>
    </div>
  );
}

/** Whisper-quiet caption row beneath the composer pill, with a hairline vertical divider between items. */
export function ComposerMeta({ children }: { children: ReactNode }) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 px-3 text-[12px] text-muted empty:hidden [&>*:not(:first-child)]:relative [&>*:not(:first-child)]:pl-2.5 [&>*:not(:first-child)]:before:absolute [&>*:not(:first-child)]:before:top-1/2 [&>*:not(:first-child)]:before:left-0 [&>*:not(:first-child)]:before:h-3 [&>*:not(:first-child)]:before:w-px [&>*:not(:first-child)]:before:-translate-y-1/2 [&>*:not(:first-child)]:before:bg-line-strong">
      {children}
    </div>
  );
}
