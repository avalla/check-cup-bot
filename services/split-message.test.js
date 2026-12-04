import { describe, expect, test } from 'bun:test';
import { splitMessage } from './split-message.js';

describe('splitMessage', () => {
  test('un testo corto resta un solo messaggio', () => {
    expect(splitMessage('a\nb')).toEqual(['a\nb']);
  });

  test('spezza sulle righe senza superare il limite', () => {
    const text = Array.from({ length: 300 }, (_, i) => `- riga ${i} ${'x'.repeat(30)}`).join('\n');
    const chunks = splitMessage(text, 1000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(1000);
    }
    expect(chunks.join('\n')).toBe(text);
  });

  test('taglia una singola riga più lunga del limite', () => {
    const chunks = splitMessage('y'.repeat(25), 10);
    expect(chunks).toEqual(['y'.repeat(10), 'y'.repeat(10), 'y'.repeat(5)]);
  });

  test('preserva le righe vuote interne e ignora un testo vuoto', () => {
    expect(splitMessage('a\n\nb')).toEqual(['a\n\nb']);
    expect(splitMessage('')).toEqual([]);
  });
});
