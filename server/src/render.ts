import type { AnswerPart, Script } from '../../shared/types.js';
import type { ParsedNotetype } from './apkg/parse.js';

/**
 * Turns a note's raw `\x1f`-separated fields into what the review screen shows.
 *
 * The field order is taken from the Anki template and preserved exactly — for
 * the Pimsleur note type that means the answer shows Kanji before the romaji
 * reading, because that is what the template says.
 */

const FIELD_REF = /\{\{([^}]+)\}\}/g;
const SOUND = /\[sound:([^\]]+)\]/g;
const JP = /[　-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ]/;

export interface RenderedNote {
  prompt: string;
  answerParts: AnswerPart[];
  audioFilenames: string[];
}

/**
 * Field names referenced by a template side, in order, without duplicates.
 *
 * `{{FrontSide}}` is not one of them. It is Anki's "repeat the front here", and
 * it opens the back of its standard card; the review screen keeps the question
 * in view above the answer, so there is nothing left for it to add.
 */
export function templateFields(format: string): string[] {
  const out: string[] = [];
  for (const m of format.matchAll(FIELD_REF)) {
    const name = m[1]!.trim();
    if (!name || name.startsWith('#') || name.startsWith('^') || name.startsWith('/')) continue;
    if (name.includes(':')) continue; // filters are refused at import, not here
    if (name === 'FrontSide') continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

export function detectScript(text: string): Script {
  return JP.test(text) ? 'jp' : 'latin';
}

export function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Removes `[sound:…]` markers, returning the cleaned text and the filenames. */
export function extractSounds(text: string): { text: string; sounds: string[] } {
  const sounds: string[] = [];
  const cleaned = text.replace(SOUND, (_, name: string) => {
    sounds.push(name.trim());
    return '';
  });
  return { text: cleaned, sounds };
}

function clean(raw: string): { text: string; sounds: string[] } {
  const { text, sounds } = extractSounds(raw);
  const stripped = decodeEntities(text.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''));
  return { text: stripped.replace(/[ \t]+/g, ' ').trim(), sounds };
}

export function renderNote(notetype: ParsedNotetype, fields: string[]): RenderedNote {
  const template = notetype.templates[0];
  if (!template) throw new Error(`Note type "${notetype.name}" has no card template.`);

  const byName = new Map<string, string>();
  notetype.fieldNames.forEach((name, i) => byName.set(name, fields[i] ?? ''));

  const promptFields = templateFields(template.qfmt);
  const answerFieldNames = templateFields(template.afmt).filter((f) => !promptFields.includes(f));

  const audio: string[] = [];
  const promptChunks: string[] = [];
  for (const name of promptFields) {
    const { text, sounds } = clean(byName.get(name) ?? '');
    audio.push(...sounds);
    if (text) promptChunks.push(text);
  }

  const answerParts: AnswerPart[] = [];
  for (const name of answerFieldNames) {
    const { text, sounds } = clean(byName.get(name) ?? '');
    audio.push(...sounds);
    if (!text) continue;
    answerParts.push({ field: name, text, script: detectScript(text) });
  }

  return { prompt: promptChunks.join('\n'), answerParts, audioFilenames: audio };
}
