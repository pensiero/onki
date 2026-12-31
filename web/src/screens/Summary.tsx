import { useState } from 'react';
import type { HomeState } from '../../../shared/types';
import { levelLabel, STAGE_ORDER } from '../../../shared/types';
import type { StageLevel } from '../../../shared/types';
import { ActionButton, tierVar, nextBatchLine } from '../components';
import { api } from '../api';
import { waitingAnswers } from '../outbox';
import { sessionLength } from '../../../shared/session';
import type { SessionOutcome } from './Review';

interface Props {
  outcome: SessionOutcome;
  home: HomeState | null;
  onAgain: () => Promise<void>;
  onDone: () => void;
  /** Something here changed what is owed: a resurrected card is due in minutes. */
  onChanged: () => void;
}

/**
 * The review loop itself is emotionally neutral. This is where the payoff gets
 * delivered — so it leads with what changed, not with a score.
 */
export default function Summary({ outcome, home, onAgain, onDone, onChanged }: Props) {
  const accuracy = outcome.reviewed > 0 ? Math.round((outcome.correct / outcome.reviewed) * 100) : 0;
  const remaining = home ? home.dueNow + home.newRemaining : 0;
  // The size the server will actually hand over, stretch included: this button
  // said "Next 20" over a session that then held 24.
  const next = Math.min(remaining, sessionLength(home?.sessionSize ?? 20, remaining));
  const unsent = waitingAnswers();
  const minutes = Math.max(1, Math.round(outcome.durationMs / 60000));

  return (
    <div className="screen screen--enter">
      <div className="hero">
        <div className="hero__value">{outcome.reviewed}</div>
        <p className="hero__caption">
          {outcome.practice ? 'practised' : 'reviewed'}, {accuracy}% right, {minutes} min
        </p>
      </div>

      {unsent > 0 && (
        <div className="notice notice--quiet" style={{ marginTop: 18 }}>
          {unsent === 1 ? 'One answer is' : unsent + ' answers are'} kept on this phone until the connection is back.
          What moved up or down shows after that.
        </div>
      )}

      {outcome.burned > 0 && (
        <div className="notice" style={{ marginTop: 18 }}>
          {outcome.burned === 1 ? 'One item reached Burned.' : outcome.burned + ' items reached Burned.'} They
          won’t come up in reviews again; practise them from Progress.
        </div>
      )}

      {outcome.forgottenBurned.length > 0 && <Resurrect items={outcome.forgottenBurned} onChanged={onChanged} />}

      {outcome.promotions.length > 0 && (
        <section className="section">
          <h2 className="section__title">Moved up</h2>
          <Moves moves={byDestination(outcome.promotions)} />
        </section>
      )}

      {/*
        * Said in the same voice as "Moved up", not hidden and not dramatised. A
        * drop that is never named reads, weeks later, as a card that was
        * forgotten and kept its place.
        */}
      {outcome.demotions.length > 0 && (
        <section className="section">
          <h2 className="section__title">Moved down</h2>
          <Moves moves={outcome.demotions} />
        </section>
      )}

      <section className="section">
        <p style={{ margin: 0, color: 'var(--ink-muted)' }}>
          {remaining > 0 ? remaining + ' still waiting.' : 'All caught up. ' + nextBatchLine(home)}
        </p>
      </section>

      <div className={'stack' + (remaining > 0 ? ' stack--pair' : ' stack--after')}>
        {remaining > 0 && <ActionButton className="cta" onClick={onAgain}>Next {next}</ActionButton>}
        <button className={remaining > 0 ? 'ghost' : 'cta'} onClick={onDone}>Done for now</button>
      </div>
    </div>
  );
}

type Move = { prompt: string; from: StageLevel; to: StageLevel };

/** Highest level reached first. */
function rank(level: StageLevel): number {
  return STAGE_ORDER.indexOf(level.stage) * 100 + (level.step ?? 0);
}

/**
 * Best moves lead: a burn is the one a sitting most wants named, and it used to
 * arrive ninth in grading order, under a cut at eight, announced in the notice
 * and missing from the list beneath it. Stable, so ties keep session order.
 */
function byDestination(moves: Move[]): Move[] {
  return [...moves].sort((a, b) => rank(b.to) - rank(a.to));
}

/**
 * Every move, uncut. A session is twenty cards, so the list is bounded by the
 * session; and the buttons sit below the fold either way, so a cut saved no
 * scroll — it only hid the thing this screen exists to say.
 */
function Moves({ moves }: { moves: Move[] }) {
  return (
    <div style={{ marginTop: 6 }}>
      {moves.map((move, i) => (
        <div key={i} className="promo">
          <span className="tier-dot" style={tierVar(move.to.stage)} />
          <span style={{ flex: 1, minWidth: 0 }}>{move.prompt}</span>
          <span className="promo__arrow">
            {levelLabel(move.from)} → {levelLabel(move.to)}
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * Where a resurrection is offered: beside the evidence for it.
 *
 * A Forgot in burned practice changes nothing by itself — practice never writes
 * to the schedule, and one missed recall on a tired evening is not proof a word
 * has gone. So bringing a card back is a separate, per-item tap, made with the
 * misses in front of you. It goes back as a lapse, due in minutes (see
 * `resurrect` on the server), which is why "what's left" below refreshes.
 */
function Resurrect({ items, onChanged }: { items: { cardId: number; prompt: string }[]; onChanged: () => void }) {
  const [state, setState] = useState<Record<number, 'done' | 'failed'>>({});

  const bringBack = async (cardId: number) => {
    try {
      await api.resurrect(cardId);
      setState((s) => ({ ...s, [cardId]: 'done' }));
      onChanged();
    } catch {
      setState((s) => ({ ...s, [cardId]: 'failed' }));
    }
  };

  return (
    <section className="section">
      <h2 className="section__title">Burned, but forgotten</h2>
      <div style={{ marginTop: 6 }}>
        {items.map((item) => (
          <div key={item.cardId} className="promo">
            <span className="tier-dot" style={tierVar('burned')} />
            <span style={{ flex: 1, minWidth: 0 }}>{item.prompt}</span>
            {state[item.cardId] === 'done' ? (
              <span className="promo__arrow">Back in reviews</span>
            ) : (
              <ActionButton className="linkbtn" onClick={() => bringBack(item.cardId)}>
                {state[item.cardId] === 'failed' ? 'Try again' : 'Back to reviews'}
              </ActionButton>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
