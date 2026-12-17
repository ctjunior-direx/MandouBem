import { describe, expect, it } from 'vitest';
import {
  applyStyleToRunRange,
  countUserChars,
  DEFAULT_NOTE_PAPER,
  DEFAULT_NOTE_STYLE,
  getNotePaperColor,
  MAX_MESSAGE_CHARS,
  NOTE_PAPER_COLORS,
  normalizeNoteStyle,
  parseNoteStyleJson,
  serializeNoteStyle,
  validateMessage,
} from '../src/shared/text-rules';

describe('text-rules (150 user-perceived characters)', () => {
  it('counts grapheme clusters accurately for emojis, ZWJ sequences, skin tones and combining marks', () => {
    expect(countUserChars('👨‍👩‍👧‍👦')).toBe(1);
    expect(countUserChars('👏🏽')).toBe(1);
    expect(countUserChars('a\u0301')).toBe(1); // decomposed á
    expect(countUserChars('á')).toBe(1); // composed á
    expect(countUserChars('Mandou bem 🚀👏🏽')).toBe(13);
  });

  it('accepts exactly 150 user-perceived characters and rejects 151', () => {
    const exact150 = '🚀'.repeat(MAX_MESSAGE_CHARS);
    expect(countUserChars(exact150)).toBe(150);
    expect(validateMessage(exact150).ok).toBe(true);

    const over151 = '🚀'.repeat(MAX_MESSAGE_CHARS + 1);
    const res = validateMessage(over151);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('TOO_LONG');
    expect(res.charCount).toBe(151);
  });

  it('rejects empty or whitespace-only messages', () => {
    expect(validateMessage('').errorCode).toBe('EMPTY');
    expect(validateMessage('   \n\t  ').errorCode).toBe('EMPTY');
  });

  it('rejects disallowed control characters while normalizing CRLF to LF', () => {
    expect(validateMessage('oi\u0000tudo bem').errorCode).toBe('INVALID_CHARS');
    const multiline = validateMessage('Linha 1\r\nLinha 2\rLinha 3');
    expect(multiline.ok).toBe(true);
    expect(multiline.normalized).toBe('Linha 1\nLinha 2\nLinha 3');
  });

  it('treats HTML-like strings as inert plain text without executing or mutating legitimate punctuation', () => {
    const res = validateMessage('3 < 5 & <b>obrigado</b>');
    expect(res.ok).toBe(true);
    expect(res.normalized).toBe('3 < 5 & <b>obrigado</b>');
  });

  it('strictly validates NoteStyle via allowlist and ignores arbitrary/unsafe values', () => {
    expect(normalizeNoteStyle(null)).toEqual(DEFAULT_NOTE_STYLE);
    expect(serializeNoteStyle(DEFAULT_NOTE_STYLE)).toBeNull();

    const custom = normalizeNoteStyle({
      bold: true,
      italic: true,
      underline: true,
      color: 'teal',
      size: 'lg',
      align: 'center',
    });
    expect(custom).toEqual({
      bold: true,
      italic: true,
      underline: true,
      color: 'teal',
      size: 'lg',
      align: 'center',
      paper: 'yellow',
    });

    const serialized = serializeNoteStyle(custom);
    expect(serialized).toBeTruthy();
    expect(parseNoteStyleJson(serialized)).toEqual(custom);

    // Rejects arbitrary CSS colors, giant sizes, or malformed values
    const unsafe = normalizeNoteStyle({
      bold: 'yes',
      italic: 1,
      underline: true,
      color: 'url(javascript:alert(1))',
      size: '999px',
      align: 'justify',
      paper: 'neon-rainbow',
    });
    expect(unsafe).toEqual({
      bold: false,
      italic: false,
      underline: true,
      color: 'ink',
      size: 'md',
      align: 'left',
      paper: 'yellow',
    });
    expect(parseNoteStyleJson('{invalid-json')).toEqual(DEFAULT_NOTE_STYLE);
  });

  it('supports exactly 5 post-it paper colors with yellow as default and persists non-default paper', () => {
    expect(NOTE_PAPER_COLORS).toEqual(['yellow', 'pink', 'blue', 'green', 'orange']);
    expect(DEFAULT_NOTE_PAPER).toBe('yellow');
    expect(getNotePaperColor(undefined)).toBe('yellow');
    expect(getNotePaperColor({ ...DEFAULT_NOTE_STYLE, paper: 'blue' })).toBe('blue');

    const pinkOnly = normalizeNoteStyle({ paper: 'pink' });
    expect(pinkOnly.paper).toBe('pink');
    const serialized = serializeNoteStyle(pinkOnly);
    expect(serialized).toBeTruthy();
    expect(parseNoteStyleJson(serialized).paper).toBe('pink');
  });

  it('applies per-word/per-letter styles cleanly via TextRun ranges and validates against message', () => {
    const initial = [{ text: 'Mandou muito bem!' }];
    // Format only "muito" (indices 7..12) with bold + crimson + lg
    const formatted = applyStyleToRunRange(initial, 7, 12, {
      bold: true,
      color: 'crimson',
      size: 'lg',
    });
    expect(formatted).toEqual([
      { text: 'Mandou ' },
      { text: 'muito', bold: true, color: 'crimson', size: 'lg' },
      { text: ' bem!' },
    ]);

    const style = normalizeNoteStyle(
      { ...DEFAULT_NOTE_STYLE, runs: formatted },
      'Mandou muito bem!',
    );
    expect(style.runs).toEqual(formatted);

    // Mismatched runs are safely discarded when message text does not match
    const mismatched = normalizeNoteStyle(
      { ...DEFAULT_NOTE_STYLE, runs: [{ text: 'Outro texto', bold: true }] },
      'Mandou muito bem!',
    );
    expect(mismatched.runs).toBeUndefined();
  });
});
