import { useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { STAGE_ORDER, STAGE_LABEL, type StageName } from '../../../shared/types';
import type { ForecastBucket, HeatmapDay, StageHistoryPoint, HomeState } from '../../../shared/types';

export const tierVar = (stage: StageName): CSSProperties =>
  ({ '--tier': 'var(--' + stage + ')' } as CSSProperties);

/**
 * A button that shows it is working until what it started has answered. The
 * label keeps its place under the spinner, so nothing changes size. `busy` is
 * for work that starts elsewhere, like a file being read.
 */
export function ActionButton({ onClick, busy, disabled, ...rest }:
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> & { onClick: () => unknown; busy?: boolean }) {
  const [working, setWorking] = useState(false);
  const waiting = busy || working;
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || waiting}
      aria-busy={waiting || undefined}
      onClick={async () => {
        setWorking(true);
        try { await onClick(); } finally { setWorking(false); }
      }}
    />
  );
}

/**
 * The signature object.
 *
 * One proportional strip carrying all five stages, and the only place colour
 * appears at scale. Watching the dark Burned band widen from the right IS the
 * achievement mechanic; showing five equal-weight counters instead would bury
 * it among four numbers that barely move.
 */
export function StageBar({ stages, notStarted }: { stages: Record<StageName, number>; notStarted?: number }) {
  return (
    <div className="stagebar">
      <div className="stagebar__track" role="img" aria-label={STAGE_ORDER.map((s) => STAGE_LABEL[s] + ' ' + stages[s]).join(', ')}>
        {STAGE_ORDER.map((stage) => (
          <div
            key={stage}
            className="stagebar__seg"
            style={{ flexGrow: stages[stage], background: 'var(--' + stage + ')' }}
          />
        ))}
      </div>
      <div className="stagebar__legend">
        {STAGE_ORDER.map((stage) => (
          <div key={stage} className="stagebar__item">
            <span className="stagebar__count">{figure(stages[stage])}</span>
            <StageName stage={stage} />
          </div>
        ))}
      </div>
      {/* Unstarted cards are said beside the bar, never inside it: they have no
          stage, and in Apprentice they were most of it. */}
      {!!notStarted && <p className="label stagebar__rest">{figure(notStarted)} not started yet</p>}
    </div>
  );
}

/** A stage's name beside its colour: the key to every chart that uses one. */
export function StageName({ stage }: { stage: StageName }) {
  return <span className="stagename" style={tierVar(stage)}>{STAGE_LABEL[stage]}</span>;
}

/** How much is coming, and when. The queue is visibly finite. */
export function Forecast({ buckets }: { buckets: ForecastBucket[] }) {
  const days = buckets.slice(0, 14);
  const peak = Math.max(1, ...days.map((b) => b.count));
  return (
    <div>
      <div className="forecast">
        {days.map((bucket, i) => (
          <div key={bucket.date} className="forecast__col" title={bucket.date + ': ' + bucket.count}>
            <div
              className={'forecast__bar' + (i === 0 ? ' forecast__bar--today' : '')}
              style={{ height: Math.max(2, (bucket.count / peak) * 100) + '%' }}
            />
          </div>
        ))}
      </div>
      <div className="forecast__axis">
        <span className="label">Today</span>
        <span className="label">In 2 weeks</span>
      </div>
    </div>
  );
}

/**
 * The deliberate replacement for a streak counter: it records the same
 * information without creating an incentive to press Remembered on a card you
 * failed at 23:50 to protect a number.
 */
export function Heatmap({ days }: { days: HeatmapDay[] }) {
  const peak = Math.max(1, ...days.map((d) => d.reviews));
  const recent = days.slice(-364);
  return (
    <div className="heatmap">
      {recent.map((day) => {
        const intensity = day.reviews === 0 ? 0 : 0.22 + 0.78 * Math.sqrt(day.reviews / peak);
        return (
          <div
            key={day.date}
            className="heatmap__cell"
            title={day.date + ': ' + day.reviews + ' reviews'}
            style={
              day.reviews > 0
                ? { background: 'color-mix(in srgb, var(--shu) ' + Math.round(intensity * 100) + '%, var(--paper-sunken))' }
                : undefined
            }
          />
        );
      })}
    </div>
  );
}

/** Items migrating rightward, and Burned growing. The mechanic made legible. */
export function StageHistory({ points }: { points: StageHistoryPoint[] }) {
  if (points.length < 2) {
    return <p className="field__hint">Shows after two days of reviews.</p>;
  }
  const shown = points.slice(-90);
  const totalOf = (point: StageHistoryPoint) => STAGE_ORDER.reduce((sum, s) => sum + point[s], 0) || 1;

  /*
   * Slowed cuts across the stages rather than being one of them, so it is a line
   * over the bars rather than a sixth band: the share of the collection wearing
   * the mark, read from the bottom like the bands. Rising means misses are
   * landing faster than remembered days wear them off. Days snapshotted before
   * it was counted break the line rather than drawing it at zero.
   */
  const runs: string[] = [];
  let run: string[] = [];
  shown.forEach((point, i) => {
    if (point.slowed == null) {
      if (run.length) runs.push(run.join(' '));
      run = [];
      return;
    }
    run.push(i + 0.5 + ',' + (100 - (point.slowed / totalOf(point)) * 100));
  });
  if (run.length) runs.push(run.join(' '));

  const slowed = shown[shown.length - 1]?.slowed;

  return (
    <>
    <div className="stagehistory">
      {shown.map((point) => {
        const total = totalOf(point);
        return (
          <div key={point.date} className="stagehistory__col"
               title={point.date + (point.slowed == null ? '' : ', ' + point.slowed + ' slowed')}>
            {STAGE_ORDER.map((stage) => (
              <div key={stage} style={{ height: (point[stage] / total) * 100 + '%', background: 'var(--' + stage + ')' }} />
            ))}
          </div>
        );
      })}
      <svg className="stagehistory__slowed" viewBox={'0 0 ' + shown.length + ' 100'} preserveAspectRatio="none" aria-hidden>
        {/* A run of one day is a point, which a polyline does not draw: it
            gets a dash across its own column instead. */}
        {runs.map((points, i) => (
          <polyline key={i} points={points.includes(' ') ? points : shiftDash(points)} />
        ))}
      </svg>
    </div>
    <div className="stagehistory__key">
      {STAGE_ORDER.map((stage) => <StageName key={stage} stage={stage} />)}
      {slowed != null && <span className="stagename stagename--slowed">{slowed} slowed by a recent miss</span>}
    </div>
    </>
  );
}

/** One point widened to its column, so a single day of data still shows. */
function shiftDash(point: string): string {
  const [x, y] = point.split(',').map(Number) as [number, number];
  return (x - 0.5) + ',' + y + ' ' + (x + 0.5) + ',' + y;
}

/**
 * Icons earn their place on the two surfaces you hit without reading — the tab
 * bar, and the pair of controls under a card you are mid-session on. Everywhere
 * else the interface says what it means in words, because a settings row
 * explained by a pictogram is a puzzle, not a shortcut. Every glyph in the app
 * is one stroke weight, no fill, and inherits the text colour: set in the same
 * register as its label, not decorating it.
 */
export function TabIcon({ name }: { name: 'home' | 'progress' | 'settings' }) {
  const common = {
    className: 'tab__icon', viewBox: '0 0 20 20', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const, 'aria-hidden': true,
  };
  if (name === 'home') {
    // The queue: a card, with the edge of the next one showing behind it.
    return (
      <svg {...common}>
        <rect x="3" y="6.8" width="14" height="10.2" rx="2.5" />
        <path d="M6.3 3.6h7.4" />
      </svg>
    );
  }
  if (name === 'progress') {
    // Stage history: three columns, growing.
    return (
      <svg {...common}>
        <path d="M4 16v-3M10 16V8.5M16 16V4.5" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M3 7h7.8M15.2 7H17M3 13h1.8M9.2 13H17" />
      <circle cx="13" cy="7" r="2.2" />
      <circle cx="7" cy="13" r="2.2" />
    </svg>
  );
}

/**
 * The two session controls, which are not the same kind of thing at all.
 *
 * "End session" leaves; "Undo" reaches backwards. They sat side by side in
 * identical grey boxes, so the destructive-feeling one and the corrective one
 * were told apart only by reading. A glyph and a weight do that faster: Undo
 * keeps the raised paper of a primary control, End session steps back to a
 * plain outline.
 *
 * Replay lives here too, and not because a third session control was wanted:
 * `.replay` has always set a 7px gap for an icon that was never drawn, so the
 * label sat off-centre with a hole beside it. The three glyphs are one family
 * and one stroke weight.
 */
export function ActionIcon({ name }: { name: 'end' | 'undo' | 'replay' }) {
  const common = {
    className: 'action__icon', viewBox: '0 0 20 20', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const, 'aria-hidden': true,
  };
  if (name === 'replay') {
    // The same stroke that turns back on itself as Undo, with a play head in it:
    // hearing the clip again and un-answering a card are both "go back", and the
    // pair reads as one family rather than as two unrelated pictograms.
    return (
      <svg {...common}>
        <path d="M4.4 9.2a6 6 0 1 1 1.2 5.2" />
        <path d="M3.4 4.8v4.6h4.6" />
        <path d="M9 8.2 12.6 10 9 11.8Z" />
      </svg>
    );
  }
  if (name === 'end') {
    // Out through the door, rather than an X: the session is left, not deleted.
    return (
      <svg {...common}>
        <path d="M12.4 3.6H5.2a1.6 1.6 0 0 0-1.6 1.6v9.6a1.6 1.6 0 0 0 1.6 1.6h7.2" />
        <path d="M11.6 10h5.2M14.6 7.4 17.2 10l-2.6 2.6" />
      </svg>
    );
  }
  // A stroke that turns back on itself.
  return (
    <svg {...common}>
      <path d="M4.4 9.2a6 6 0 1 1 1.2 5.2" />
      <path d="M3.4 4.8v4.6h4.6" />
    </svg>
  );
}

export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <div className="section__head">
        <h2 className="section__title">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/**
 * A block standing where a value will be, until the value arrives.
 *
 * Deliberately dumb: it knows a width and a height and nothing about what is
 * being waited for. The part that makes it bearable — that it is invisible for
 * the first fifth of a second, so a normal round trip never shows one — is in
 * `.skel`, not here. See the comment there before reaching for a timer.
 */
export function Skeleton({ width, height = 13, className }: { width: number | string; height?: number; className?: string }) {
  return <span className={'skel' + (className ? ' ' + className : '')} style={{ width, height }} aria-hidden />;
}

/** Settings, before its code or its values are here. */
export function SettingsSkeleton() {
  return (
    <div className="screen" aria-busy>
      <Section title="Decks"><Skeleton width="100%" height={236} /></Section>
    </div>
  );
}

export function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div>
      <div className="stat__value">{value}</div>
      <div className="stat__label">{label}</div>
    </div>
  );
}

/** 1 review, 2 reviews, 1,284 reviews. */
export function count(n: number, one: string, many = one + 's'): string {
  return figure(n) + ' ' + (n === 1 ? one : many);
}
export const figure = (n: number) => n.toLocaleString('en-GB');

export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return minutes + ' min';
  const hours = Math.floor(minutes / 60);
  return figure(hours) + ' h ' + (minutes % 60) + ' min';
}

export function formatWhen(iso: string | null): string {
  if (!iso) return 'nothing scheduled';
  const delta = new Date(iso).getTime() - Date.now();
  if (delta <= 0) return 'now';
  const minutes = Math.round(delta / 60000);
  if (minutes < 60) return 'in ' + minutes + ' min';
  const hours = Math.round(minutes / 60);
  if (hours < 24) return 'in ' + hours + (hours === 1 ? ' hour' : ' hours');
  const days = Math.round(hours / 24);
  return 'in ' + days + (days === 1 ? ' day' : ' days');
}

/**
 * When the next session is, and what will be in it.
 *
 * "Next batch in 18 hours" answered the smaller half of the question. An hour
 * count alone does not say whether it is worth opening the app then — three
 * reviews and fifteen new cards are the same eighteen hours and completely
 * different mornings — and it was reading the review clock only, while new
 * cards run on the day rollover. Both go in one sentence: the time, then the
 * queue as it will stand at that time.
 */
export function nextBatchLine(state: HomeState | null): string {
  const next = state?.nextSession ?? null;
  if (!next) return 'Nothing scheduled.';

  const parts: string[] = [];
  if (next.reviews > 0) parts.push(count(next.reviews, 'review'));
  if (next.newCards > 0) parts.push(figure(next.newCards) + ' new');
  const when = 'Next session ' + formatWhen(next.at);
  // A session with nothing in it cannot be reached — `at` is derived from
  // something becoming available — but the sentence must still end properly if
  // the counts and the clock ever disagree.
  return parts.length > 0 ? when + ', ' + parts.join(' and ') + '.' : when + '.';
}
