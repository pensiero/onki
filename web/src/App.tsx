import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { HomeState, ProgressState, QueueCard } from '../../shared/types';
import { api, ApiError, isOnline, REACHABILITY_EVENT } from './api';
import { readCache, writeCache, clearCache } from './cache';
import { flush, waitingAnswers, OUTBOX_EVENT } from './outbox';
import { heldCounts, heldSession, refreshPack } from './offline';
import Home, { HomeSkeleton } from './screens/Home';
import Review, { type SessionOutcome } from './screens/Review';
import Summary from './screens/Summary';
import Progress, { ProgressSkeleton } from './screens/Progress';
import FirstDeck from './screens/FirstDeck';
import Welcome from './screens/Welcome';
import { SettingsSkeleton, TabIcon } from './components';

// Its controls weigh more than the rest of the app, and most opens never see
// them: they are fetched once Today is up, not before it.
const loadSettings = () => import('./screens/Settings');
const Settings = lazy(loadSettings);

type Tab = 'home' | 'progress' | 'settings';
const TABS: { id: Tab; label: string }[] = [
  { id: 'home', label: 'Today' },
  { id: 'progress', label: 'Progress' },
  { id: 'settings', label: 'Settings' },
];
/** The tab lives in the address, so a reload, a link and Back all find it. */
const tabInUrl = (): Tab => TABS.find(({ id }) => location.hash === '#' + id)?.id ?? 'home';

// What a sitting draws from: what is owed, ordinary practice, or the burned pool.
type Run = 'session' | 'practice' | 'burned';
type Mode =
  | { kind: 'tab' }
  | { kind: 'welcome' }
  | { kind: 'review'; cards: QueueCard[]; run: Run }
  | { kind: 'summary'; outcome: SessionOutcome };

export default function App() {
  // Every screen starts from the last state this device saw, so a tab change
  // and a cold start paint at once instead of after a round trip to the server.
  const cachedHome = readCache<HomeState>('home');
  const [signedIn, setSignedIn] = useState<boolean | null>(cachedHome ? true : null);
  const [tab, setTab] = useState<Tab>(tabInUrl);
  // Set by an import into an empty app, so the screen that did it can finish.
  const [added, setAdded] = useState(false);
  // Per device, and only asked while there is no deck: whoever has one is not new.
  const [welcomed, setWelcomed] = useState(() => readCache<boolean>('welcomed') ?? false);
  // Reached from elsewhere without a password: the server says so with a 403.
  const [closed, setClosed] = useState(false);
  const [mode, setMode] = useState<Mode>({ kind: 'tab' });
  const [home, setHome] = useState<HomeState | null>(cachedHome);
  const [progress, setProgress] = useState<ProgressState | null>(() => readCache<ProgressState>('progress'));

  /**
   * Whether a refresh is in flight — asked by Home, which has one claim it must
   * not make on cached numbers alone. Set for every refresh and not only at
   * boot, because a phone holds this app alive for days: coming back to it at
   * breakfast, the cached "nothing due" is as old as bedtime.
   *
   * It is cleared when the request *finishes*, not when it succeeds. On a dead
   * connection there is no better answer coming, and the alternative is a screen
   * that waits forever on a promise that has already been broken — the offline
   * banner is what says so, and it says it better than a placeholder would.
   */
  const [checking, setChecking] = useState(true);

  const refreshing = useLinger(checking, 700);

  // The next session, fetched ahead of the tap. buildSession only reads, so
  // asking early costs nothing and Start reviewing opens on the first card
  // instead of on a wait.
  const queued = useRef<QueueCard[] | null>(null);

  /**
   * The counts as the phone can work them out alone. The cached ones describe
   * the last time the server was asked, which after a sitting given offline is
   * before it, and on the next morning is yesterday's "nothing due". Never
   * cached: they are a stand-in, and the server's numbers replace them.
   */
  const standIn = useCallback(() => {
    queued.current = null;
    const counts = heldCounts();
    if (counts) setHome((now) => now && { ...now, ...counts });
  }, []);

  const refreshHome = useCallback(async (changed = false) => {
    setChecking(true);
    if (!isOnline()) standIn();
    try {
      // What the phone is holding goes first. Asked before it has heard them,
      // the server would count cards you have already answered.
      const blocked = await flush();
      if (blocked) throw blocked;
      const next = await api.home();
      setHome(next);
      writeCache('home', next);
      setSignedIn(true);
      setClosed(false);
      queued.current = null;
      void api.session().then(({ cards }) => { queued.current = cards; }).catch(() => {});
      void refreshPack(changed).catch(() => {});
      void loadSettings().catch(() => {});
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) { setSignedIn(false); clearCache(); }
      else if (err instanceof ApiError && err.status === 403) setClosed(true);
      else standIn();
    } finally {
      setChecking(false);
    }
  }, [standIn]);

  // One boot: /api/home doubles as the auth probe (a 401 means show the login
  // screen), which removes an entire serial round trip that /api/me used to
  // spend before anything could be requested.
  useEffect(() => {
    void refreshHome();
    // Deliberately nothing else. Progress and Settings used to be fetched here
    // too, warming tabs most opens never visit — and the progress payload is by
    // far the largest thing this app moves. Both screens paint from their cached
    // copy and refresh themselves when actually opened, so the eager fetch bought
    // nothing and was charged to whatever connection you happened to be on.
  }, [refreshHome]);

  useEffect(() => {
    if (signedIn && tab === 'progress') {
      void api.progress().then((p) => { setProgress(p); writeCache('progress', p); }).catch(() => {});
    }
  }, [signedIn, tab]);

  // Each tab keeps its own place on the page.
  const places = useRef<Partial<Record<Tab, number>>>({});
  const openTab = (next: Tab) => {
    if (next === tab) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    places.current[tab] = window.scrollY;
    history.pushState(null, '', next === 'home' ? location.pathname : '#' + next);
    setTab(next);
  };
  useLayoutEffect(() => { window.scrollTo(0, places.current[tab] ?? 0); }, [tab]);
  useEffect(() => {
    const follow = () => setTab(tabInUrl());
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);

  /**
   * A phone never reloads this app.
   *
   * Installed to the home screen, it is a page that stays alive in the
   * background for days: come back to it and every number on screen is as old
   * as the last time you opened it — "next session in 25 minutes" long after
   * that session came and went — and the only way to correct it was to
   * force-quit. Coming back to the front, and coming back onto a network, are
   * the same question asked twice, and the answer to both is to ask the server
   * again.
   *
   * Never during a session. The queue in front of you is the one thing on this
   * device the server does not know about, and there is nothing on the review
   * screen that a refresh would improve.
   */
  useEffect(() => {
    if (mode.kind === 'review') return;
    const probe = () => { if (document.visibilityState === 'visible') void refreshHome(); };
    document.addEventListener('visibilitychange', probe);
    window.addEventListener('online', probe);
    return () => {
      document.removeEventListener('visibilitychange', probe);
      window.removeEventListener('online', probe);
    };
  }, [refreshHome, mode.kind]);

  /**
   * The one thing a session does with a returning connection: send what is
   * waiting. It touches nothing on screen, so it is the exception to the rule
   * above rather than a breach of it.
   */
  useEffect(() => {
    if (mode.kind !== 'review') return;
    const send = () => { if (document.visibilityState === 'visible') void flush(); };
    document.addEventListener('visibilitychange', send);
    window.addEventListener('online', send);
    return () => {
      document.removeEventListener('visibilitychange', send);
      window.removeEventListener('online', send);
    };
  }, [mode.kind]);

  const start = useCallback(async (run: Run) => {
    let cards = run === 'session' ? queued.current : null;
    queued.current = null;
    if (!cards) {
      try {
        if (!isOnline()) throw new ApiError('Offline', 0);
        const blocked = await flush();
        if (blocked) throw blocked;
        cards = (run === 'session' ? await api.session() : await api.practice(run === 'burned' ? 'burned' : 'introduced')).cards;
      } catch {
        // Practice draws from the whole collection, which the phone does not
        // hold; the offline line above is why nothing opened.
        if (run !== 'session') return;
        cards = heldSession();
      }
    }
    if (cards.length === 0) { void refreshHome(); return; }
    setMode({ kind: 'review', cards, run });
  }, [refreshHome]);

  /**
   * The summary waits for the counts it is about to state.
   *
   * It used to be shown immediately beside a `home` that was still describing
   * the session you had just finished, so "what's left" landed wrong and
   * corrected itself a moment later — and the correction was the part you
   * noticed. The review screen holds its last frame for the length of this
   * fetch, so the wait is covered rather than blank. Not indefinitely, though:
   * on a connection that has died the wait would be the full request timeout,
   * and a slightly stale summary beats an answered card that will not leave.
   */
  const finish = useCallback(async (outcome: SessionOutcome) => {
    await Promise.race([refreshHome(), new Promise((resolve) => setTimeout(resolve, 1200))]);
    setMode({ kind: 'summary', outcome });
  }, [refreshHome]);

  if (closed) return <NoPassword />;

  // Nothing cached and nothing answered yet: the very first open on a device,
  // and the only screen in the app with no last-known state to paint from. It
  // used to be a blank page for the length of the round trip. The wordmark is
  // the honest half of what is coming — it is the same on Home and on the login
  // form, so it is not a guess about which of the two this turns out to be.
  if (signedIn === null) {
    return (
      <div className="app app--updating">
        <header className="topbar">
          <span className="wordmark">音<span>記</span></span>
        </header>
        <HomeSkeleton />
      </div>
    );
  }
  if (!signedIn) return <Login onSignedIn={() => void refreshHome()} />;

  if (mode.kind === 'review') {
    return (
      <>
        <Connection reviewing />
        <Review
          cards={mode.cards}
          practice={mode.run !== 'session'}
          onFinish={finish}
          onQuit={() => { void refreshHome(); setMode({ kind: 'tab' }); }}
        />
      </>
    );
  }

  // Only Today is painted from numbers this refresh is about to replace.
  const updating = refreshing && mode.kind === 'tab' && tab === 'home';

  const noDeck = home !== null && (home.totalCards === 0 || added);
  const welcome = mode.kind === 'welcome' || (mode.kind === 'tab' && noDeck && !added && !welcomed && tab !== 'settings');

  return (
    <div className={'app' + (updating ? ' app--updating' : '')}>
      <Connection />
      <header className="topbar">
        <span className="wordmark">音<span>記</span></span>
        <span className="label">
          {mode.kind === 'summary' ? 'Session complete' : updating ? 'Updating' : ''}
        </span>
        {mode.kind === 'tab' && (
          <nav className="tabs">
            {TABS.map(({ id, label }) => (
              <button
                key={id}
                className={'tab' + (tab === id ? ' tab--on' : '')}
                aria-current={tab === id ? 'page' : undefined}
                onClick={() => openTab(id)}
              >
                <TabIcon name={id} />
                {label}
              </button>
            ))}
          </nav>
        )}
      </header>

      {mode.kind === 'summary' ? (
        <Summary
          outcome={mode.outcome}
          home={home}
          // "Next N" is labelled with what is owed, so it opens what is owed —
          // after practice too. It used to start another practice run under a
          // count of reviews, and after a resurrection that meant the card you
          // had just brought back was the one thing it would not show you.
          onAgain={() => start('session')}
          onDone={() => setMode({ kind: 'tab' })}
          onChanged={() => void refreshHome()}
        />
      ) : welcome ? (
        <Welcome
          last={noDeck ? 'Add your first deck' : 'Done'}
          onDone={() => {
            writeCache('welcomed', true);
            setWelcomed(true);
            setMode({ kind: 'tab' });
          }}
        />
      ) : noDeck && tab !== 'settings' ? (
        <FirstDeck
          added={added}
          onImported={() => { setAdded(true); void refreshHome(true); }}
          onDone={() => setAdded(false)}
        />
      ) : tab === 'home' ? (
        home
          ? <Home state={home} confirmed={!checking} onStart={() => start('session')} onPractice={() => start('practice')} />
          : <HomeSkeleton />
      ) : tab === 'progress' ? (
        progress
          ? (
            <Progress
              state={progress}
              onChanged={() => api.progress().then((p) => { setProgress(p); writeCache('progress', p); })}
              onPracticeBurned={() => start('burned')}
            />
          )
          : <ProgressSkeleton />
      ) : (
        <Suspense fallback={<SettingsSkeleton />}>
          <Settings onChanged={() => void refreshHome(true)} onIntroduction={() => setMode({ kind: 'welcome' })} />
        </Suspense>
      )}
    </div>
  );
}

/**
 * A flag that, once up, stays up long enough to be seen.
 *
 * The round trip to the server is a couple of hundred milliseconds on a good
 * connection. An animation cut off there is a flicker, which reads as a fault
 * rather than as work being done. Only the look of the screen waits for this:
 * the numbers change the moment they arrive, and the button works throughout.
 */
function useLinger(active: boolean, ms: number): boolean {
  const [shown, setShown] = useState(active);
  const since = useRef(Date.now());
  useEffect(() => {
    if (active) {
      since.current = Date.now();
      setShown(true);
      return;
    }
    const timer = setTimeout(() => setShown(false), Math.max(0, ms - (Date.now() - since.current)));
    return () => clearTimeout(timer);
  }, [active, ms]);
  return shown;
}

/**
 * The only alert this app has.
 *
 * It answers one question — why is nothing happening — and it is asked at the
 * worst possible moment, mid-session on a train. Two signals feed it, because
 * neither is sufficient alone: the OS knows when the radio is off, and only a
 * real request knows whether anything is on the other end of a wifi that says
 * it is connected.
 *
 * It is no longer a warning. Answers are kept on the phone and sent when the
 * connection returns (see outbox.ts), so the line says how many are held, which
 * is the thing you would otherwise wonder.
 *
 * Reload is offered everywhere except inside a session, where it would throw
 * away the cards you have not answered yet. There, the next grade to get
 * through clears this line.
 */
function Connection({ reviewing }: { reviewing?: boolean }) {
  const [ok, setOk] = useState(true);
  const [waiting, setWaiting] = useState(waitingAnswers);

  useEffect(() => {
    const update = () => { setOk(isOnline()); setWaiting(waitingAnswers()); };
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    window.addEventListener(REACHABILITY_EVENT, update);
    window.addEventListener(OUTBOX_EVENT, update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
      window.removeEventListener(REACHABILITY_EVENT, update);
      window.removeEventListener(OUTBOX_EVENT, update);
    };
  }, []);

  if (ok) return null;

  return (
    <div className={'offline' + (reviewing ? ' offline--float' : '')} role="status">
      <span>
        {waiting > 0
          ? 'Offline, ' + waiting + (waiting === 1 ? ' answer' : ' answers') + ' kept here'
          : reviewing ? 'Offline, answers are kept here' : 'Offline'}
      </span>
      {!reviewing && <button className="linkbtn" onClick={() => location.reload()}>Reload</button>}
    </div>
  );
}

/** onki answers only its own computer until it has a password. */
function NoPassword() {
  return (
    <div className="centre">
      <div className="wordmark" style={{ fontSize: 34 }}>音<span>記</span></div>
      <h1 className="title title--centre">This onki has no password</h1>
      <p className="intro">
        So it opens only on the computer it runs on, at <code>localhost</code>. To open it from anywhere else, stop it
        there, run <code>npm run set-password</code>, and start it again.
      </p>
    </div>
  );
}

function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login(password);
      onSignedIn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not sign in.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="centre" onSubmit={submit}>
      <div className="wordmark" style={{ fontSize: 34 }}>音<span>記</span></div>
      <label className="login__field">
        Password
        <input
          type="password" value={password} onChange={(e) => setPassword(e.target.value)}
          autoComplete="current-password" autoFocus
        />
      </label>
      {error && <div className="notice">{error}</div>}
      <button className="cta" type="submit" disabled={busy || password.length === 0} aria-busy={busy || undefined}>
        Sign in
      </button>
    </form>
  );
}
