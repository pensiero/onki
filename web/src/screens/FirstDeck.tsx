import { useState } from 'react';
import { ActionButton } from '../components';
import ImportDeck from '../components/ImportDeck';
import { useOfflineAudio } from '../components/OfflineAudio';

/**
 * What Today and Progress are until there is a deck: without one neither has
 * anything to say. It stays after the import, for the one thing worth doing
 * before the first session.
 */
export default function FirstDeck({ added, onImported, onDone }: { added: boolean; onImported: () => void; onDone: () => void }) {
  const [version, setVersion] = useState(0);
  const audio = useOfflineAudio(version);

  return (
    <div className="screen">
      <h1 className="title">{added ? 'Your deck is ready' : 'Add your first deck'}</h1>
      {added && (
        <div className="stack stack--after">
          <button className="cta" onClick={onDone}>Continue</button>
          {audio.missing > 0 && (
            <ActionButton className="ghost" busy={audio.progress !== null} onClick={audio.save}>
              Save the audio for offline, {audio.size}
            </ActionButton>
          )}
          {audio.error && <div className="notice" role="alert">{audio.error}</div>}
        </div>
      )}
      <ImportDeck primary done={added} onImported={() => { setVersion((v) => v + 1); onImported(); }} />
    </div>
  );
}
