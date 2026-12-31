import type { HomeState } from '../../../shared/types';
import { ActionButton, figure, StageBar, Section, Skeleton, nextBatchLine } from '../components';

interface Props {
  state: HomeState;
  /** Whether the server has answered since the app was last brought to the front. */
  confirmed: boolean;
  onStart: () => Promise<void>;
  onPractice: () => Promise<void>;
}

/**
 * What is waiting, and the one button that deals with it.
 *
 * The deck list used to sit at the bottom of this screen. It is gone: a deck is
 * something you configure once and then forget, and its counts are a breakdown
 * of a number this screen already states in a single 64px digit. Everything
 * about decks — on/off, their daily allowance, what each is contributing today —
 * now lives in Settings, where the rest of the management is.
 */
export default function Home({ state, confirmed, onStart, onPractice }: Props) {
  const waiting = state.dueNow + state.newRemaining;
  const nothingToDo = waiting === 0;

  /**
   * Zero is the one number on this screen that is not safe to paint from the
   * cache, because the screen does not merely show it — it acts on it. "Nothing
   * due", "All caught up" and a dead button are three assertions that the day is
   * over, and the cached payload saying zero is usually last night's, written at
   * the moment the day genuinely was. Opening the app the next morning therefore
   * greeted the one thing it exists to prevent: a confident, wrong, finished.
   *
   * Every other value is painted as it always was. A cached 12 that turns out to
   * be 23 was never a lie about what to do next, and holding it back would cost
   * the instant paint that the whole cache exists to buy.
   */
  const unsure = nothingToDo && !confirmed;

  return (
    <div className="screen">
      <div className="hero" aria-busy={unsure}>
        {unsure ? <Skeleton className="skel--hero" width={88} height={44} /> : (
          <div className={'hero__value' + (nothingToDo ? ' hero__value--none' : '')}>{figure(waiting)}</div>
        )}
        <p className="hero__caption">
          {unsure ? <Skeleton width={148} height={11} /> : nothingToDo ? 'Nothing due. ' + nextBatchLine(state) : (
            // The figure above is the total: split only when there are two kinds.
            state.newRemaining === 0 ? 'to review'
              : state.dueNow === 0 ? 'new'
                : figure(state.dueNow) + ' to review, ' + figure(state.newRemaining) + ' new'
          )}
        </p>
      </div>

      <div className="stack stack--pair">
        {/* Live, not disabled, while unsure: `start` already handles a session
            that comes back empty by refreshing rather than opening, so the worst
            an eager tap can do is ask the question this screen is waiting on.
            Quiet, though. Vermilion says there is something to do, and on a day
            with nothing due it flashed that on every open and took it back. */}
        <ActionButton className={'cta' + (unsure ? ' cta--unsure' : '')} onClick={onStart} disabled={nothingToDo && confirmed}>
          {unsure ? 'Checking…' : 'Start reviewing'}
        </ActionButton>
        {/* "Extra" is the caveat: it changes nothing about the schedule. */}
        <ActionButton className="ghost" onClick={onPractice}>Extra practice</ActionButton>
      </div>

      <Section title="Progression">
        <StageBar stages={state.stages} notStarted={state.notStarted} />
      </Section>
    </div>
  );
}

/**
 * The first open on a device that has never held this app, which is the one
 * case the cache cannot cover. It used to paint nothing at all until the round
 * trip landed — a black screen on a phone that has just been asked to launch
 * something, which reads as a failure rather than as a wait.
 *
 * It is the shape of the screen, not a shape in general: the same hero, the same
 * two buttons, the same section beneath them, so what arrives replaces this
 * rather than displacing it.
 */
export function HomeSkeleton() {
  return (
    <div className="screen" aria-busy>
      <div className="hero">
        <Skeleton className="skel--hero" width={88} height={44} />
        <p className="hero__caption"><Skeleton width={148} height={11} /></p>
      </div>
      <div className="stack stack--pair">
        <Skeleton width="100%" height={53} />
        <Skeleton width="100%" height={53} />
      </div>
      <Section title="Progression">
        <Skeleton width="100%" height={44} />
      </Section>
    </div>
  );
}
