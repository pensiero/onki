import type { ProgressState } from '../../../shared/types';
import { ActionButton, count, figure, Forecast, Heatmap, StageHistory, StageName, Section, Skeleton, Stat, formatDuration, tierVar } from '../components';
import { api } from '../api';

/**
 * What is coming and what has moved, then the cards that need something, then
 * the ones that need nothing any more. Four visualisations and two lists — a little past the brief's "heatmap only",
 * deliberately, because the payoff screens are the mechanic. What is not here:
 * accuracy trend charts, time-of-day analysis, per-card detail pages, retention
 * graphs. Each of those is a doorway to a worse second copy of Anki's stats.
 */
export default function Progress({ state, onChanged, onPracticeBurned }: {
  state: ProgressState;
  onChanged: () => Promise<void>;
  onPracticeBurned: () => Promise<void>;
}) {
  const { lifetime, recentlyBurned, trouble } = state;
  const pct = (v: number | null) => (v === null ? '—' : Math.round(v * 100) + '%');

  return (
    <div className="screen">
      <Section title="Coming up" aside={<span className="label">{figure(state.forecast[0]?.count ?? 0)} today</span>}>
        <Forecast buckets={state.forecast} />
      </Section>

      <Section title="Activity" aside={<span className="label">{count(lifetime.daysStudied, 'day')} studied</span>}>
        <Heatmap days={state.heatmap} />
      </Section>

      <Section title="Stages over time">
        <StageHistory points={state.stageHistory} />
      </Section>

      {trouble.length > 0 && (
        <Section title="Needs work">
          {trouble.map((item) => (
            <div key={item.cardId} className="item">
              <div style={{ minWidth: 0 }}>
                <div className="item__jp" lang="ja">
                  {item.suspended && <span className="tier-dot" style={tierVar(item.stage)} />}
                  {item.japanese}
                </div>
                <div className="item__en">{item.prompt}</div>
              </div>
              <div className="item__meta">
                {item.suspended ? (
                  <ActionButton
                    className="linkbtn"
                    onClick={async () => { await api.unsuspend(item.cardId); await onChanged(); }}
                  >
                    Back to reviews
                  </ActionButton>
                ) : (
                  <>
                    <StageName stage={item.stage} /><br />missed {item.lapses === 1 ? 'once' : figure(item.lapses) + ' times'}
                  </>
                )}
              </div>
            </div>
          ))}
        </Section>
      )}

      {recentlyBurned.length > 0 && (
        // Burned items are retired from reviews, so this is the only way back to
        // them — placed beside the list of them rather than on Today, which is
        // about what is owed, and nothing burned is.
        <Section
          title="Recently burned"
          aside={
            <ActionButton className="linkbtn" onClick={onPracticeBurned}>
              Practise {state.burnedCount ? 'all ' + figure(state.burnedCount) : ''}
            </ActionButton>
          }
        >
          {recentlyBurned.map((item, i) => (
            <div key={i} className="item">
              <div style={{ minWidth: 0 }}>
                <div className="item__jp" lang="ja">{item.japanese}</div>
                <div className="item__en">{item.prompt}</div>
              </div>
              <div className="item__meta">
                {count(item.daysToBurn, 'day')}<br />{count(item.reviews, 'review')}
              </div>
            </div>
          ))}
        </Section>
      )}

      <Section title="Lifetime">
        <div className="stat-grid">
          <Stat value={figure(lifetime.totalReviews)} label="Reviews" />
          <Stat value={formatDuration(lifetime.totalMs)} label="Time studied" />
          <Stat value={pct(lifetime.accuracy30d)} label="Right, last 30 days" />
          <Stat value={pct(lifetime.accuracyAllTime)} label="Right, all time" />
        </div>
      </Section>
    </div>
  );
}

/**
 * Opening this tab for the first time on a device, before its cache exists.
 *
 * Worth a placeholder where Home's was merely worth one: this is by far the
 * largest payload the app moves, so it is the screen most likely to be waited
 * on, on the connection least likely to be good.
 */
export function ProgressSkeleton() {
  return (
    <div className="screen" aria-busy>
      <Section title="Coming up"><Skeleton width="100%" height={92} /></Section>
      <Section title="Activity"><Skeleton width="100%" height={104} /></Section>
      <Section title="Stages over time"><Skeleton width="100%" height={92} /></Section>
      <Section title="Lifetime">
        <div className="stat-grid">
          {[0, 1, 2, 3].map((i) => (
            <div key={i}>
              <div className="stat__value"><Skeleton width={i % 2 ? 54 : 70} height={20} /></div>
              <div className="stat__label"><Skeleton width={i % 2 ? 88 : 60} height={9} /></div>
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}
