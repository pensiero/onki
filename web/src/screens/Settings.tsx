import { useEffect, useState, type ReactNode } from 'react';
import { STAGE_BANDS, type StageName } from '../../../shared/types';
import { api, type SettingsPayload } from '../api';
import { readCache, writeCache, clearCache, clearDeviceStorage } from '../cache';
import { ActionButton, count, Section, SettingsSkeleton, Skeleton } from '../components';
import { Choice, Stepper, Toggle } from '../components/controls';
import ImportDeck from '../components/ImportDeck';
import { useOfflineAudio } from '../components/OfflineAudio';

const from = (stage: StageName) => STAGE_BANDS.find((band) => band.name === stage)!.minStability;

type PushState = 'unsupported' | 'off' | 'on' | 'blocked';

/**
 * The complete settings list, and it stays this short on purpose.
 *
 * Two kinds of number live here and they used to read as one: what enters the
 * collection (new cards per day, per deck and capped globally) and what one
 * sitting puts in front of you (session length). The first is a commitment you
 * are making to your future self — every new card is a stream of reviews on days
 * you have not lived yet. The second is only the size of the batch: change it
 * and nothing is owed differently, you just get handed more or fewer at a time.
 * So they sit in separate sections. What stays read-only is the scheduler
 * itself: decisions with a simulation behind them.
 */
export default function Settings({ onChanged, onIntroduction }: { onChanged: () => void; onIntroduction: () => void }) {
  // Seeded from the last known payload: this screen is remounted on every
  // visit, and refetching from nothing meant "Loading…" every single time.
  const [settings, setSettings] = useState<SettingsPayload | null>(() => readCache<SettingsPayload>('settings'));
  const [failed, setFailed] = useState(false);
  const [imports, setImports] = useState(0);
  const audio = useOfflineAudio(imports);

  const load = () => api.settings().then((next) => { setSettings(next); writeCache('settings', next); }).catch(() => {});
  useEffect(() => { void load(); }, []);

  const save = async (change: Promise<unknown>) => {
    setFailed(false);
    try { await change; } catch { setFailed(true); }
    await load();
    onChanged();
  };
  const patch = (body: Parameters<typeof api.saveSettings>[0]) => save(api.saveSettings(body));
  const patchDeck = (id: number, body: { newPerDay?: number; paused?: boolean }) => save(api.saveDeck(id, body));

  if (!settings) return <SettingsSkeleton />;

  const offsetHours = settings.anchorOffsetMinutes / 60;

  return (
    <div className="screen">
      {failed && <div className="notice notice--float" role="alert">That change wasn’t saved. Check the connection and try again.</div>}

      <Section title="Decks">
        {settings.decks.map((deck) => (
          <div key={deck.id} className={'deck' + (deck.paused ? ' deck--off' : '')}>
            <Field label={deck.name} hint={count(deck.totalCards, 'card') + (deck.paused ? ', not in reviews' : '')}>
              <Toggle label={deck.name + ' in reviews'} on={!deck.paused} onChange={(on) => void patchDeck(deck.id, { paused: !on })} />
            </Field>
            {!deck.paused && (
              <Field label="New cards a day">
                <Stepper
                  label={'New cards a day from ' + deck.name} value={deck.newPerDay} min={0} max={200}
                  onSave={(newPerDay) => void patchDeck(deck.id, { newPerDay })}
                />
              </Field>
            )}
          </div>
        ))}
        {settings.decks.length > 0 && (
          <Field label="New cards a day, all decks together" hint="The most you get, whatever each deck allows">
            <Stepper
              label="New cards a day, all decks together" value={settings.globalNewPerDay} min={0} max={200}
              onSave={(globalNewPerDay) => void patch({ globalNewPerDay })}
            />
          </Field>
        )}
        <div className="section__action">
          <ImportDeck onImported={() => { setImports((n) => n + 1); void load(); onChanged(); }} />
        </div>
      </Section>

      <Section title="Sessions">
        <Field label="Cards in a session" hint="About how many you do in one go, not a daily limit">
          <Stepper
            label="Cards in a session" value={settings.sessionSize}
            min={settings.sessionSizeRange.min} max={settings.sessionSizeRange.max}
            onSave={(sessionSize) => void patch({ sessionSize })}
          />
        </Field>
        <Field label="New cards come" hint="Before, among or after the reviews">
          <Choice
            label="New cards come" value={settings.newCardOrder} onChange={(newCardOrder) => void patch({ newCardOrder })}
            options={[{ value: 'first', label: 'First' }, { value: 'mixed', label: 'Mixed in' }, { value: 'last', label: 'Last' }]}
          />
        </Field>
        <Field label="A new day starts at" hint={'UTC' + (offsetHours >= 0 ? '+' : '') + offsetHours + ', also when you travel'}>
          <Choice
            label="A new day starts at" value={settings.rolloverHour} onChange={(rolloverHour) => void patch({ rolloverHour })}
            options={Array.from({ length: 24 }, (_, hour) => ({ value: hour, label: String(hour).padStart(2, '0') + ':00' }))}
          />
        </Field>
        {settings.reminders !== false && <Reminder />}
      </Section>

      <Section title="This device">
        {(!audio.known || audio.total > 0) && <Field
          label="Audio for offline"
          hint={
            !audio.known ? <Skeleton width={120} />
              : audio.progress ? audio.progress.done + ' of ' + audio.progress.total
                : audio.missing === 0 ? 'All saved' : audio.total - audio.missing + ' of ' + audio.total + ' saved'
          }
        >
          {audio.missing < audio.total && !audio.progress && (
            <ActionButton className="ghost ghost--inline" onClick={audio.remove}>Remove</ActionButton>
          )}
          {audio.missing > 0 && (
            <ActionButton className="ghost ghost--inline" busy={audio.progress !== null} onClick={audio.save}>
              Save {audio.size}
            </ActionButton>
          )}
        </Field>}
        {audio.error && <div className="notice" role="alert">{audio.error}</div>}
        <Field label="Saved screens and cards" hint="Clear them if something looks wrong. Your progress is kept.">
          <ActionButton
            className="ghost ghost--inline"
            onClick={async () => { await clearDeviceStorage(); location.reload(); }}
          >
            Clear
          </ActionButton>
        </Field>
      </Section>

      <Section title="How reviews work">
        <Field label="Introduction">
          <button className="ghost ghost--inline" onClick={onIntroduction}>Open</button>
        </Field>
        <Field
          label="Stages"
          hint={
            'How long a card should stay in your memory: Guru from ' + from('guru') + ' days, Master from ' + from('master')
              + ', Enlightened from ' + from('enlightened') + ', Burned from ' + from('burned') + '. Burned cards stop coming up.'
          }
        />
        <Field label="Target recall" hint="How often you should still know a card when it comes back">{Math.round(settings.scheduler.desiredRetention * 100)}%</Field>
        <Field label="A card you miss comes back">At the end of the session</Field>
        <Field label="A card is paused after" hint="It waits in Progress, under Needs work">{settings.scheduler.leechThreshold} misses</Field>
      </Section>

      {settings.password === false ? (
        <Section title="Password">
          <Field
            label="None"
            hint={
              <>
                Only this computer can open onki. Before you put it on a server, or to open it on your phone, stop it,
                run <code>npm run set-password</code> and start it again.
              </>
            }
          />
        </Section>
      ) : (
        <div className="section">
          <ActionButton className="ghost ghost--danger" onClick={async () => { await api.logout(); clearCache(); location.reload(); }}>
            Sign out
          </ActionButton>
        </div>
      )}
    </div>
  );
}

/** One thing you can set: what it is on the left, the control on the right. */
function Field({ label, hint, children }: { label: string; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className="field">
      <div className="field__body">
        <div>{label}</div>
        {hint && <div className="field__hint">{hint}</div>}
      </div>
      {children && <div className="field__control">{children}</div>}
    </div>
  );
}

function Reminder() {
  const [state, setState] = useState<PushState>('off');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) { setState('unsupported'); return; }
    if (Notification.permission === 'denied') { setState('blocked'); return; }
    void navigator.serviceWorker.ready
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => setState(sub ? 'on' : 'off'))
      .catch(() => setState('off'));
  }, []);

  /** Must run inside the tap: iOS only shows the prompt from a user gesture. */
  const turnOn = async () => {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { setState(permission === 'denied' ? 'blocked' : 'off'); return; }
    const { publicKey } = await api.pushKey();
    if (!publicKey) throw new Error('This server cannot send reminders.');
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
    await api.subscribe(subscription.toJSON() as PushSubscriptionJSON);
    setState('on');
  };

  const turnOff = async () => {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) {
      await api.unsubscribe(subscription.endpoint);
      await subscription.unsubscribe();
    }
    setState('off');
  };

  const change = async () => {
    setError(null);
    setBusy(true);
    try { await (state === 'on' ? turnOff() : turnOn()); }
    catch (err) { setError(err instanceof Error ? err.message : 'The reminder could not be changed.'); }
    finally { setBusy(false); }
  };

  return (
    <>
      <Field
        label="Daily reminder"
        hint={
          state === 'unsupported' ? 'On iPhone, add onki to your Home Screen first.'
            : state === 'blocked' ? 'Notifications for onki are off in the system settings.'
              : 'When reviews are waiting'
        }
      >
        {(state === 'on' || state === 'off') && (
          <Toggle label="Daily reminder" on={state === 'on'} busy={busy} onChange={() => void change()} />
        )}
      </Field>
      {error && <div className="notice" role="alert">{error}</div>}
    </>
  );
}
