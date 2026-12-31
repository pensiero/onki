import { useEffect, useState } from 'react';
import { STAGE_BANDS, STAGE_ORDER, type Grade, type StageName as Stage } from '../../../shared/types';
import { StageName, TabIcon } from '../components';

const from = (stage: Stage) => STAGE_BANDS.find((band) => band.name === stage)!.minStability;

/** What each button does to a card, said when it is pressed. */
const ANSWERS: { grade: Grade; label: string; look: string; then: string }[] = [
  { grade: 'forgot', label: 'Forgot', look: 'forgot', then: 'You see it again at the end of the session. On a new card this button says Not yet.' },
  { grade: 'got_it', label: 'Remembered', look: 'got', then: 'It comes back in a day or more, and later each time you remember it.' },
  { grade: 'easy', label: 'Easy', look: 'easy', then: 'It stays away longer than after Remembered.' },
];

const PLACES = [
  { icon: 'home', name: 'Today', what: 'How many cards are waiting, and the button to start.' },
  { icon: 'progress', name: 'Progress', what: 'What is coming, what you have done, and the cards you keep missing.' },
  { icon: 'settings', name: 'Settings', what: 'Your decks, how many new cards a day, and how long a session is.' },
] as const;

/**
 * The first thing a new person sees, and again from Settings when they ask.
 *
 * The card in it can be turned and answered, because that one gesture is the
 * whole app and is quicker done than described. It is not a real card: nothing
 * here reaches the server.
 */
export default function Welcome({ last, onDone }: {
  /** What the last button says: where it leads depends on who opened this. */
  last: string;
  onDone: () => void;
}) {
  const [step, setStep] = useState(0);
  const steps = [TryACard, Stages, Places];
  const Step = steps[step]!;
  const final = step === steps.length - 1;
  useEffect(() => { window.scrollTo(0, 0); }, [step]);

  return (
    <div className="screen">
      <Step />
      <div className="stack stack--pair">
        <button className="cta" onClick={() => (final ? onDone() : setStep(step + 1))}>{final ? last : 'Next'}</button>
        <button className="ghost" onClick={() => (step === 0 ? onDone() : setStep(step - 1))}>
          {step === 0 ? 'Skip the introduction' : 'Back'}
        </button>
      </div>
    </div>
  );
}

function TryACard() {
  const [revealed, setRevealed] = useState(false);
  const [answer, setAnswer] = useState<Grade | null>(null);

  return (
    <>
      <h1 className="title">Welcome to onki</h1>
      <p className="intro">
        onki shows you a card again shortly before you would forget it. Try one: say the answer to yourself, then tap the card.
      </p>
      <div className="sample">
        <button className="card" onClick={() => setRevealed(true)} aria-label={revealed ? undefined : 'Thank you. Tap to see the answer'}>
          <span className="card__prompt">Thank you</span>
          {revealed ? (
            <span className="answer">
              <span className="answer__jp" lang="ja">ありがとう</span>
              <span className="answer__latin">arigatō</span>
            </span>
          ) : <span className="card__hint">Tap to see the answer</span>}
        </button>
      </div>
      {/* Here before they can be used, so turning the card moves nothing. */}
      <div className={'grades--sample' + (revealed ? '' : ' grades--waiting')} aria-hidden={!revealed}>
        <div className="grades grades--three">
          {ANSWERS.map(({ grade, label, look }) => (
            <button key={grade} className={'grade grade--' + look} disabled={!revealed} aria-pressed={answer === grade} onClick={() => setAnswer(grade)}>
              {label}
            </button>
          ))}
        </div>
        <p className="intro intro--answer" role="status">
          {ANSWERS.find(({ grade }) => grade === answer)?.then ?? 'Say how it went. Press each one to see what it does.'}
        </p>
      </div>
    </>
  );
}

function Stages() {
  const what: Record<Stage, string> = {
    apprentice: 'New, or missed not long ago',
    guru: 'Should last ' + from('guru') + ' days or more',
    master: from('master') + ' days or more',
    enlightened: from('enlightened') + ' days or more',
    burned: from('burned') + ' days or more: it stops coming up',
  };
  return (
    <>
      <h1 className="title">Cards climb five stages</h1>
      <p className="intro">The stage says how long a card should last in your memory. Remembering it moves it up, missing it can move it down.</p>
      {STAGE_ORDER.map((stage) => (
        <div key={stage} className="field">
          <StageName stage={stage} />
          <span className="field__hint">{what[stage]}</span>
        </div>
      ))}
    </>
  );
}

function Places() {
  return (
    <>
      <h1 className="title">Where things are</h1>
      {PLACES.map(({ icon, name, what }) => (
        <div key={name} className="field field--place">
          <TabIcon name={icon} />
          <div className="field__body">
            <div>{name}</div>
            <div className="field__hint">{what}</div>
          </div>
        </div>
      ))}
      <p className="intro">Cards come in decks, made with Anki, a free program for computers. You need one to start.</p>
    </>
  );
}
