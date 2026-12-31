import { useRef, useState } from 'react';
import { api, type ImportReport } from '../api';
import { ActionButton } from '.';

/**
 * The one way a deck gets in: on the first screen of an empty app, and beside
 * the decks in Settings afterwards.
 */
export default function ImportDeck({ primary, done, onImported }: {
  /** The one thing its screen is for. */
  primary?: boolean;
  /** Say what came in, and offer nothing more. */
  done?: boolean;
  onImported: () => void;
}) {
  const [reports, setReports] = useState<ImportReport[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const run = async (file: File) => {
    setImporting(true);
    setError(null);
    setReports([]);
    try {
      setReports((await api.importApkg(file)).reports);
      onImported();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That file could not be read.');
    } finally {
      setImporting(false);
      // Cleared, or choosing the same file again would change nothing.
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div className="stack">
      <input
        ref={fileRef} type="file" accept=".apkg" hidden
        onChange={(e) => { const f = e.currentTarget.files?.[0]; if (f) void run(f); }}
      />
      {!done && <ActionButton className={primary ? 'cta' : 'ghost'} busy={importing} onClick={() => fileRef.current?.click()}>
        {primary ? 'Choose an .apkg file' : 'Add or update a deck'}
      </ActionButton>}

      {error && <div className="notice" role="alert">{error}</div>}
      {reports.map((r) => (
        <div key={r.deckName} className="notice notice--quiet" role="status">
          <strong>{r.deckName}</strong>
          {'\n' + changes(r)}
          {r.warnings.map((w) => '\n' + w).join('')}
        </div>
      ))}

      {!done && <details className="help" open={primary}>
        <summary>Where to get a deck</summary>
        <ol>
          <li>
            Open Anki on a computer. If you have no deck yet, download one
            from <a href="https://ankiweb.net/shared/decks" target="_blank" rel="noreferrer">AnkiWeb</a> and open it there.
          </li>
          <li>Choose File, then Export. Tick “Include media” for the audio, and untick “Support older Anki versions”.</li>
          <li>Add the .apkg file here.</li>
        </ol>
        <p>
          The front of a card is the question, the back is the answer; audio is optional. Cards with gaps to fill
          (cloze) or answers to type do not work, and pictures are not shown. To update a deck, add it again: your progress is kept.
        </p>
      </details>}
    </div>
  );
}

function changes(r: ImportReport): string {
  const parts = [
    r.notesCreated > 0 && r.notesCreated + ' new',
    r.notesUpdated > 0 && r.notesUpdated + ' updated',
    r.notesHidden > 0 && r.notesHidden + ' hidden',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : 'Nothing has changed';
}
