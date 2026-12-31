import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { QueueCard, GradeResult, Grade, StageLevel, CardState } from '../../../shared/types';
import { levelLabel } from '../../../shared/types';
import { newId } from '../api';
import { submit, takeBack } from '../outbox';
import { markAnswered } from '../offline';
import { ActionIcon } from '../components';

export interface SessionOutcome {
  reviewed: number;
  correct: number;
  durationMs: number;
  promotions: { prompt: string; from: StageLevel; to: StageLevel }[];
  /** Cards a Forgot took down a stage. Said as plainly as the ones that went up. */
  demotions: { prompt: string; from: StageLevel; to: StageLevel }[];
  burned: number;
  practice: boolean;
  /** Burned cards missed in burned practice: the evidence a resurrection is offered on. */
  forgottenBurned: { cardId: number; prompt: string }[];
}

interface Props {
  cards: QueueCard[];
  practice: boolean;
  onFinish: (outcome: SessionOutcome) => void;
  onQuit: () => void;
}

const STAGE_RANK = ['apprentice', 'guru', 'master', 'enlightened', 'burned'];

/**
 * A card in the queue, plus the one thing only this sitting knows about it.
 *
 * A Forgot on a Guru or Master card drops it to Apprentice on the spot, and the
 * repeat used to say only "Again" — so the next time you saw the card's stage it
 * was already climbing back, and read as a card that had been forgotten and
 * kept its place. The repeat carries the drop so it can say it. Client-side
 * only: the server has already moved the card, and this is the sentence.
 */
type SessionCard = QueueCard & {
  demotion?: { from: StageLevel; to: StageLevel };
  /** Shown once already in this sitting. */
  repeat?: boolean;
};

/**
 * What the card under your thumb actually is.
 *
 * This label used to be `isNew ? 'New' : deckName`, which meant the *same card*
 * announced itself as "New" the first time and as the deck's name ten cards
 * later — the single most confusing thing in the app, because it read as a
 * duplicate. Only a card you got wrong comes back in the same sitting now, and
 * when it does it is neither a duplicate nor a review; it says so.
 */
const KIND_LABEL: Record<CardState, string> = {
  new: 'New',
  learning: 'Learning',
  review: 'Review',
  relearning: 'Again',
};

/**
 * "Pimsleur Japanese V - Sentences + Premium Audio" is a filename, not a label.
 * The deck's identity is the part before the dash, and only the leaf of an
 * Anki `a::b::c` path is meaningful here.
 */
function shortDeck(name: string): string {
  const leaf = name.split('::').pop()?.trim() ?? '';
  return (leaf.split(/\s[-–—]\s/)[0] ?? leaf).trim();
}

/**
 * A wait as Anki writes it under its buttons: one unit, the largest that still
 * reads as a whole number, with a decimal only where the unit is coarse enough
 * for half of one to matter.
 */
function formatWait(ms: number): string {
  const trim = (n: number) => (n < 10 ? n.toFixed(1).replace(/\.0$/, '') : String(Math.round(n)));
  const minutes = ms / 60_000;
  if (minutes < 60) return Math.max(1, Math.round(minutes)) + 'm';
  const hours = minutes / 60;
  if (hours < 24) return Math.round(hours) + 'h';
  const days = hours / 24;
  if (days < 30) return Math.round(days) + 'd';
  if (days < 365) return trim(days / 30) + 'mo';
  return trim(days / 365) + 'y';
}

function describe(reviews: number, fresh: number, repeats: number): string {
  const parts: string[] = [];
  if (reviews > 0) parts.push(reviews + (reviews === 1 ? ' review' : ' reviews'));
  if (fresh > 0) parts.push(fresh + ' new');
  if (repeats > 0) parts.push(repeats + (repeats === 1 ? ' repeat' : ' repeats'));
  return parts.join(', ');
}

export default function Review({ cards: initial, practice, onFinish, onQuit }: Props) {
  const [queue, setQueue] = useState<SessionCard[]>(initial);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ticks, setTicks] = useState<('done' | 'fail')[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement>(null);
  const preloadRef = useRef<HTMLAudioElement>(null);
  const shownAt = useRef(Date.now());
  const startedAt = useRef(Date.now());
  // One sitting, and one showing of one card. The attempt is minted where
  // `shownAt` is reset — when a card appears — so a tap retried after "didn't
  // save" resends the same one and the server answers it from the grade it
  // already applied, instead of grading the card twice. A requeue or an undo
  // shows the card again, and that is a new attempt.
  const sessionId = useRef(newId());
  const attemptId = useRef(newId());
  const outcome = useRef<SessionOutcome>({
    reviewed: 0, correct: 0, durationMs: 0, promotions: [], demotions: [], burned: 0, practice, forgottenBurned: [],
  });
  // Everything undo has to put back. The server keeps one level; so do we, and
  // the queue is snapshotted rather than reconstructed because a graded card may
  // have been spliced ten places forward and "index - 1" would then restore a
  // different card than the one the server just un-graded.
  const lastAction = useRef<
    {
      queue: SessionCard[]; index: number; attemptId: string; grade: Grade;
      promotions: number; demotions: number; burned: number;
    } | null
  >(null);

  const [clipMs, setClipMs] = useState<number | null>(null);
  const [playToken, setPlayToken] = useState(0);

  const card = queue[index];
  // The card last drawn, so the screen has something to hold when `card` runs
  // off the end of the queue. See the render.
  const held = useRef<SessionCard | null>(null);

  /**
   * The queue's real shape.
   *
   * The bar used to reserve a mark for every new card, because every new card
   * was going to be seen twice — a correct answer put it on a ten-minute step
   * and it came straight back. It no longer does: only a card you got *wrong*
   * returns in this sitting, and there is no honest way to reserve marks for
   * mistakes you have not made yet. So the total holds still while you are
   * right and grows by one when you are not, which is the truth and is also the
   * only version of this bar that a correct answer can shorten.
   */
  const remaining = useMemo(() => queue.slice(index), [queue, index]);
  const counts = useMemo(() => {
    let fresh = 0;
    let reviews = 0;
    let repeats = 0;
    for (const item of remaining) {
      if (item.state === 'new') fresh += 1;
      else if (item.state === 'review') reviews += 1;
      else repeats += 1;
    }
    return { fresh, reviews, repeats };
  }, [remaining]);
  const total = ticks.length + remaining.length;

  // The audio source is attached as soon as the card appears — never inside the
  // reveal handler. iOS grants playback only within a user gesture, and the
  // gesture context survives only a synchronous call; loading a source first
  // and then playing would spend it.
  useEffect(() => {
    // Nothing to set up once the queue is spent: the last card stays revealed
    // on screen while App fetches what the summary is about to say. Resetting
    // here would blank the answer for the length of that fetch.
    if (!card) return;
    shownAt.current = Date.now();
    attemptId.current = newId();
    setRevealed(false);
    setClipMs(null);
    const audio = audioRef.current;
    if (audio && card?.audioUrl) {
      audio.src = card.audioUrl;
      audio.load();
    }
    const preload = preloadRef.current;
    const next = queue[index + 1];
    if (preload && next?.audioUrl) {
      preload.src = next.audioUrl;
      preload.load();
    }
  }, [card?.cardId, index, queue]);

  /**
   * iOS suspends the media element while the app is in the background.
   *
   * The source is still attached when you come back and `play()` still returns
   * a promise — which is then rejected, silently, because a rejected promise is
   * all a refused play gives you. So the first card of a resumed session was
   * mute and every card after it was fine: each of those got its own `load()`
   * when it appeared, which is exactly what puts the element back into a
   * playable state. This does that on the way back in, before the reveal that
   * needs it.
   */
  useEffect(() => {
    const restore = () => {
      if (document.visibilityState !== 'visible') return;
      const audio = audioRef.current;
      if (audio?.src) audio.load();
    };
    document.addEventListener('visibilitychange', restore);
    return () => document.removeEventListener('visibilitychange', restore);
  }, []);

  const reveal = useCallback(() => {
    if (revealed || !card) return;
    // FIRST statement. No await, no state update, nothing before it — otherwise
    // this fails silently on iPhone while working perfectly in desktop Safari.
    audioRef.current?.play().catch(() => {});
    setRevealed(true);
    setPlayToken((t) => t + 1);
  }, [revealed, card]);

  const replay = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    const audio = audioRef.current;
    if (!audio) return;
    audio.currentTime = 0;
    audio.play().catch(() => {});
    setPlayToken((t) => t + 1);
  }, []);

  const advance = useCallback(
    (result: GradeResult | null, grade: Grade) => {
      const failed = grade === 'forgot';
      setTicks((t) => [...t, failed ? 'fail' : 'done']);

      outcome.current.reviewed += 1;
      if (!failed) outcome.current.correct += 1;
      // Only burned practice serves cards marked burned, and practice has no
      // undo, so nothing has to take this back.
      if (failed && practice && card?.stage === 'burned'
        && !outcome.current.forgottenBurned.some((f) => f.cardId === card.cardId)) {
        outcome.current.forgottenBurned.push({ cardId: card.cardId, prompt: card.prompt });
      }
      let promoted = 0;
      let demotion: SessionCard['demotion'];
      let burned = 0;
      if (result?.stageChanged && result.stageAfter !== result.stageBefore && card) {
        // A server older than this client sends no levels; the bare stage
        // still says something true.
        const move = {
          from: result.levelBefore ?? { stage: result.stageBefore, step: null },
          to: result.levelAfter ?? { stage: result.stageAfter, step: null },
        };
        if (STAGE_RANK.indexOf(result.stageAfter) > STAGE_RANK.indexOf(result.stageBefore)) {
          outcome.current.promotions.push({ prompt: card.prompt, ...move });
          promoted = 1;
        } else {
          outcome.current.demotions.push({ prompt: card.prompt, ...move });
          demotion = move;
        }
      }
      if (result?.stageAfter === 'burned' && result.stageBefore !== 'burned') {
        outcome.current.burned += 1;
        burned = 1;
      }
      if (lastAction.current) {
        lastAction.current.promotions = promoted;
        lastAction.current.demotions = demotion ? 1 : 0;
        lastAction.current.burned = burned;
      }

      setQueue((current) => {
        const next = [...current];
        // The server decides *whether* a card returns this sitting
        // (`requeued`); the queue decides where, and the answer is the end.
        // It used to go ten cards further on, which on a twenty-card session
        // is about ninety seconds — while its button said "10m". The end is
        // the longest gap a sitting can give, it is what Anki's learn-ahead
        // does in a session this short, and it is the honest reading of the
        // "this session" the button now says instead.
        if (result?.requeued && card) {
          const [moved] = next.splice(index, 1);
          if (moved) {
            next.push({
              ...moved,
              // Relabelled with what it now is, so it comes back saying
              // "Learning" or "Again" rather than claiming to be new twice.
              state: result.stateAfter,
              isNew: false,
              repeat: true,
              stage: result.stageAfter,
              level: result.levelAfter ?? moved.level,
              // The waits it was served with were for the place it just left.
              // None is better than those, if the server sent none.
              nextIn: result.nextIn,
              thisSession: result.thisSession,
              // Kept across a second miss on the repeat: still true, and the
              // second miss cannot drop it further than Apprentice.
              demotion: demotion ?? moved.demotion,
            });
          }
          return next;
        }
        return next;
      });

      setIndex((i) => {
        // A requeued card was spliced out of this position, so the next card has
        // already slid into it.
        if (result?.requeued) return i;
        return i + 1;
      });
    },
    [card, index, practice],
  );

  const grade = useCallback(
    async (value: Grade) => {
      if (!card || busy) return;
      setBusy(true);
      setFailure(null);
      lastAction.current = {
        queue, index, attemptId: attemptId.current, grade: value, promotions: 0, demotions: 0, burned: 0,
      };
      try {
        const result = await submit({
          cardId: card.cardId, grade: value, durationMs: Date.now() - shownAt.current, practice,
          attemptId: attemptId.current, sessionId: sessionId.current,
        }, card);
        if (!practice) markAnswered(card.cardId, true);
        setCanUndo(!practice);
        // A retried attempt is answered with the grade the lost request applied,
        // which is the one the tally and undo have to agree with.
        if (lastAction.current) lastAction.current.grade = result.grade;
        advance(result, result.grade);
      } catch {
        // Never advance on a grade that neither the server nor the phone took,
        // and never sit there silently either: a dead tap on a card that will
        // not move is indistinguishable from a frozen app. A lost connection
        // does not come here any more; see `submit`.
        lastAction.current = null;
        setFailure('That answer didn’t save. Tap again.');
      } finally {
        setBusy(false);
      }
    },
    [card, busy, practice, advance, queue, index],
  );

  const undo = useCallback(async () => {
    const action = lastAction.current;
    if (!canUndo || busy || !action) return;
    setBusy(true);
    try {
      if (await takeBack(action.attemptId)) {
        const undone = action.queue[action.index];
        // Undoing a repeat leaves the first answer standing, so the card stays
        // crossed off the phone's own pile.
        if (undone && !undone.repeat) markAnswered(undone.cardId, false);
        setFailure(null);
        setTicks((t) => t.slice(0, -1));
        outcome.current.reviewed = Math.max(0, outcome.current.reviewed - 1);
        if (action.grade !== 'forgot') outcome.current.correct = Math.max(0, outcome.current.correct - 1);
        if (action.promotions > 0) outcome.current.promotions.pop();
        if (action.demotions > 0) outcome.current.demotions.pop();
        outcome.current.burned = Math.max(0, outcome.current.burned - action.burned);
        setQueue(action.queue);
        setIndex(action.index);
        setRevealed(false);
      }
    } catch {
      setFailure('That answer couldn’t be taken back.');
    } finally {
      lastAction.current = null;
      setCanUndo(false);
      setBusy(false);
    }
  }, [canUndo, busy]);

  useEffect(() => {
    if (!card && queue.length > 0) {
      outcome.current.durationMs = Date.now() - startedAt.current;
      onFinish(outcome.current);
    }
  }, [card, queue.length, onFinish]);

  // The queue is spent, the summary is one fetch away, and the honest thing to
  // show in between is the card you just answered — not an empty screen. Its
  // buttons are spent with it, so the frame reads as finished rather than as
  // something still waiting for a tap.
  if (card) held.current = card;
  const shown = card ?? held.current;
  if (!shown) return null;
  const spent = !card;

  const jp = shown.answerParts.filter((p) => p.script === 'jp');
  const latin = shown.answerParts.filter((p) => p.script !== 'jp');

  // Only worth naming the deck when the session actually spans more than one.
  const decks = new Set(queue.map((c) => c.deckName));
  const deckLabel = decks.size > 1 ? shortDeck(shown.deckName) : null;

  // A review card says where it stands rather than "Review", which the legend
  // above already counts. It is the one kind for which the stage is news: a new
  // or learning card has no standing yet, and a card back for another go has
  // just lost the one it had. The dot takes the stage's colour, the same small
  // mark the stage wears everywhere outside the stage bar.
  const standing = !practice && shown.state === 'review' && shown.level ? shown.level : null;
  // A repeat that a Forgot took down a stage names the drop instead of "Again".
  const dropped = !practice && shown.state === 'relearning' && shown.demotion ? shown.demotion : null;
  const kind = practice
    ? 'Practice'
    : standing
      ? levelLabel(standing)
      : dropped
        ? levelLabel(dropped.from) + ' → ' + levelLabel(dropped.to)
        : KIND_LABEL[shown.state];
  const kindStyle = standing ? ({ '--kind': 'var(--' + standing.stage + ')' } as CSSProperties) : undefined;

  // You cannot forget what you have never read. A card still being introduced
  // gets the honest label for what the button does there — it comes back later
  // in this session — rather than one that accuses you of losing something. The wire
  // value stays `forgot`, which is what every row of `reviews` already says and
  // what the server still reads; only the word on the glass changes.
  const missLabel = !practice && (shown.state === 'new' || shown.state === 'learning') ? 'Not yet' : 'Forgot';

  // Where each button sends the card, in the quietest type on the screen: worth
  // a glance before an Easy, never worth reading on a Remembered. Practice sends
  // nothing anywhere, so it says nothing.
  // A grade that brings the card back in this sitting says so: its due date is
  // ten minutes out, but the card returns at the end of the queue, and quoting
  // "10m" for something a minute away was the mismatch this replaced.
  // A card from the phone's own pile has no waits, only the promise to return.
  const waits = !practice ? shown.nextIn : undefined;
  const wait = (value: Grade) => {
    const text = practice ? null : shown.thisSession?.includes(value) ? 'this session' : waits && formatWait(waits[value]);
    return text && <span className="grade__wait">{text}</span>;
  };

  return (
    <div className="review">
      <div className="progress">
        <div className="progress__bar" aria-label={ticks.length + ' of ' + total + ' done'}>
          {Array.from({ length: total }, (_, i) => {
            if (i < ticks.length) return <span key={i} className={'progress__tick progress__tick--' + (ticks[i] === 'fail' ? 'fail' : 'done')} />;
            if (i === ticks.length) return <span key={i} className="progress__tick progress__tick--now" />;
            // Upcoming: new cards read heavier than reviews, and the reserved
            // repeats sit at the tail as the faintest marks of all.
            const ahead = remaining[i - ticks.length];
            const kindClass = !ahead ? 'held' : ahead.state === 'new' ? 'new' : ahead.state === 'review' ? 'review' : 'repeat';
            return <span key={i} className={'progress__tick progress__tick--' + kindClass} />;
          })}
        </div>
        {/*
          * The numbers on the right add up to the one on the left, always. That
          * is the whole point of the line: a session that says "30 left · 15
          * review · 15 new" is not hiding fifteen surprises behind those new
          * cards, and a "repeat" only ever appears once you have earned one.
          */}
        <div className="progress__legend">
          <span>{total - ticks.length} left</span>
          <span>{describe(counts.reviews, counts.fresh, counts.repeats)}</span>
        </div>
      </div>

      {/* Keyed on the card, so replacing one replays the enter animation: the
          answer does not vanish and the next prompt appear in the same frame. */}
      <div key={shown.cardId} className="card" onClick={reveal} role="button" tabIndex={0}
           aria-label={revealed ? 'Answer shown' : 'Tap to reveal'}
           onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') reveal(); }}>
        <p className="card__prompt">{shown.prompt}</p>

        {revealed ? (
          <div className="answer">
            {jp.map((part) => (
              <p key={part.field} className="answer__jp" lang="ja">{part.text}</p>
            ))}
            {latin.map((part) => (
              <p key={part.field} className="answer__latin">{part.text}</p>
            ))}
            {shown.audioUrl && (
              <>
                <div className="trace">
                  <div
                    key={playToken}
                    className="trace__fill trace__fill--running"
                    style={{ animationDuration: (clipMs ?? 2200) + 'ms' }}
                  />
                </div>
                <button className="replay" onClick={replay} aria-label="Play the audio again">
                  <ActionIcon name="replay" />Replay
                </button>
              </>
            )}
          </div>
        ) : (
          // Which deck the card came from, when that is ambiguous, and under it
          // where the card stands. Never blank: the second line is always there.
          <span className="card__hint">
            {deckLabel && <span className="card__deck">{deckLabel}</span>}
            <span className="card__standing">
              <span className={'card__kind card__kind--' + (practice ? 'review' : shown.state)} style={kindStyle}>{kind}</span>
              {standing && shown.slowed && (
                <span className="card__slowed" title="Comes back sooner for a few days, after a recent miss">
                  Slowed
                </span>
              )}
            </span>
          </span>
        )}
      </div>

      {failure && <div className="notice notice--inline">{failure}</div>}

      {revealed ? (
        <div className={'grades grades--three' + (waits ? ' grades--timed' : '')}>
          <button className="grade grade--forgot" onClick={() => grade('forgot')} disabled={busy || spent}>{missLabel}{wait('forgot')}</button>
          <button className="grade grade--got" onClick={() => grade('got_it')} disabled={busy || spent}>Remembered{wait('got_it')}</button>
          <button className="grade grade--easy" onClick={() => grade('easy')} disabled={busy || spent}>Easy{wait('easy')}</button>
        </div>
      ) : (
        <div className="actions">
          <button className="action action--end" onClick={onQuit}>
            <ActionIcon name="end" />End session
          </button>
          {/* Only when there is something to take back. A greyed Undo on the
              first card of a sitting is a control that cannot do anything,
              sitting where the thumb rests. It appears in its own slot, so End
              session never moves under you. */}
          {canUndo && (
            <button className="action action--undo" onClick={undo} disabled={busy}>
              <ActionIcon name="undo" />Undo
            </button>
          )}
        </div>
      )}

      <audio
        ref={audioRef}
        preload="auto"
        playsInline
        onLoadedMetadata={(e) => {
          const seconds = (e.currentTarget as HTMLAudioElement).duration;
          if (Number.isFinite(seconds)) setClipMs(seconds * 1000);
        }}
      />
      <audio ref={preloadRef} preload="auto" playsInline style={{ display: 'none' }} />
    </div>
  );
}
