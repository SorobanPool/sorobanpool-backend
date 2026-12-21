import { DISPLAY_NAME_MAX, normalizeDisplayName, type DisplayNameError } from './pii.js';
import { displayNameSchema } from '../app/auth.controller.js';

// #236: table-driven good and bad display names.
describe('normalizeDisplayName', () => {
  const good: [label: string, input: string, stored: string][] = [
    ['plain name', 'Mama Ngozi', 'Mama Ngozi'],
    ['trims both ends', '   Chidi O.  ', 'Chidi O.'],
    ['collapses inner whitespace', 'Alhaji    Musa', 'Alhaji Musa'],
    ['tab, newline and no-break space become one space', 'Ada\t\n\u00A0Obi', 'Ada Obi'],
    ['ideographic space', 'Ada\u3000Obi', 'Ada Obi'],
    ['NFC: e + combining acute becomes é', 'Rene\u0301e', 'Renée'],
    ['Yoruba with tone marks', 'Ọláyínká', 'Ọláyínká'],
    ['Hausa hooked letters', 'Ɗanjuma Ƙasim', 'Ɗanjuma Ƙasim'],
    ['Arabic script', 'محمد', 'محمد'],
    ['apostrophes, hyphen, ampersand, brackets', "O'Neil-Smith & Sons (Kano), Ltd.", "O'Neil-Smith & Sons (Kano), Ltd."],
    ['right single quote', 'D’Angelo', 'D’Angelo'],
    ['digits with letters', 'Shop 24 Balogun', 'Shop 24 Balogun'],
    ['emoji', 'Ngozi 🛒', 'Ngozi 🛒'],
    ['ZWJ emoji sequence', 'Ada 👩‍👧', 'Ada 👩‍👧'],
    ['flag emoji', 'Emeka 🇳🇬', 'Emeka 🇳🇬'],
    ['minimum length', 'Bo', 'Bo'],
    ['maximum length', 'a'.repeat(DISPLAY_NAME_MAX), 'a'.repeat(DISPLAY_NAME_MAX)],
  ];
  it.each(good)('accepts %s', (_label, input, stored) => {
    expect(normalizeDisplayName(input)).toEqual({ ok: true, value: stored });
  });

  const bad: [label: string, input: string, error: DisplayNameError][] = [
    ['empty', '', 'DISPLAY_NAME_EMPTY'],
    ['only whitespace', ' \t\n ', 'DISPLAY_NAME_EMPTY'],
    ['one character', 'A', 'DISPLAY_NAME_TOO_SHORT'],
    ['one character after trimming', '  A  ', 'DISPLAY_NAME_TOO_SHORT'],
    ['too long', 'a'.repeat(DISPLAY_NAME_MAX + 1), 'DISPLAY_NAME_TOO_LONG'],
    ['NUL', 'Ada\u0000Obi', 'DISPLAY_NAME_CONTROL_CHARACTER'],
    ['escape (terminal control)', 'Ada\u001B[31mObi', 'DISPLAY_NAME_CONTROL_CHARACTER'],
    ['DEL', 'Ada\u007FObi', 'DISPLAY_NAME_CONTROL_CHARACTER'],
    ['C1 control', 'Ada\u0090Obi', 'DISPLAY_NAME_CONTROL_CHARACTER'],
    ['right-to-left override', 'Ada \u202Egnp.exe', 'DISPLAY_NAME_BIDI_CHARACTER'],
    ['left-to-right embedding', 'Ada \u202AObi', 'DISPLAY_NAME_BIDI_CHARACTER'],
    ['pop directional formatting', 'Ada\u202C', 'DISPLAY_NAME_BIDI_CHARACTER'],
    ['right-to-left isolate', 'Ada \u2067Obi\u2069', 'DISPLAY_NAME_BIDI_CHARACTER'],
    ['right-to-left mark', 'Ada\u200F', 'DISPLAY_NAME_BIDI_CHARACTER'],
    ['Arabic letter mark', 'Ada\u061C', 'DISPLAY_NAME_BIDI_CHARACTER'],
    ['zero-width space', 'Ad\u200Bmin', 'DISPLAY_NAME_INVISIBLE_CHARACTER'],
    ['byte order mark', '\uFEFFAda', 'DISPLAY_NAME_INVISIBLE_CHARACTER'],
    ['soft hyphen', 'Ad\u00ADa', 'DISPLAY_NAME_INVISIBLE_CHARACTER'],
    ['markup', '<script>Ada</script>', 'DISPLAY_NAME_DISALLOWED_CHARACTER'],
    ['URL', 'https://evil.example', 'DISPLAY_NAME_DISALLOWED_CHARACTER'],
    ['handle-like @', '@admin', 'DISPLAY_NAME_DISALLOWED_CHARACTER'],
    ['digits only', '0803 123 4567', 'DISPLAY_NAME_NO_LETTER'],
    ['punctuation only', "-- ''", 'DISPLAY_NAME_NO_LETTER'],
    ['emoji only', '🛒🛒', 'DISPLAY_NAME_NO_LETTER'],
    ['stacked combining marks', 'Zalgo q\u0301\u0302\u0303\u0304\u0305', 'DISPLAY_NAME_STACKED_MARKS'],
  ];
  it.each(bad)('rejects %s', (_label, input, error) => {
    expect(normalizeDisplayName(input)).toEqual({ ok: false, error });
  });

  it('counts visible characters, not UTF-16 units', () => {
    // 50 flag emoji would be 200 UTF-16 units; each is one visible character.
    expect(normalizeDisplayName(`Ada ${'🇳🇬'.repeat(DISPLAY_NAME_MAX - 4)}`)).toMatchObject({ ok: true });
  });
});

describe('PATCH /me displayName schema', () => {
  it('stores the normalised name', () => {
    expect(displayNameSchema.parse('  Mama   Ngozi ')).toBe('Mama Ngozi');
  });

  it('reports the rule that failed as the field message', () => {
    const r = displayNameSchema.safeParse('Ada \u202Egnp');
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]!.message).toBe('DISPLAY_NAME_BIDI_CHARACTER');
  });
});
