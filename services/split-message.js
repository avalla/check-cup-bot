// Il limite di Telegram è 4096 caratteri: un po' di margine per sicurezza.
const MAX_MESSAGE_LENGTH = 4000;

/**
 * Divide un testo in pezzi inviabili come messaggi Telegram, spezzando sui ritorni a capo.
 * Una singola riga più lunga del limite viene tagliata.
 * @returns {string[]}
 */
export function splitMessage(text, max = MAX_MESSAGE_LENGTH) {
  const chunks = [];
  let current;
  const push = (piece) => {
    if (current === undefined) {
      current = piece;
    } else if (current.length + 1 + piece.length > max) {
      chunks.push(current);
      current = piece;
    } else {
      current = `${current}\n${piece}`;
    }
  };
  for (const line of text.split('\n')) {
    if (line.length === 0) {
      push('');
    }
    for (let i = 0; i < line.length; i += max) {
      push(line.slice(i, i + max));
    }
  }
  if (current !== undefined && current.trim()) {
    chunks.push(current);
  }
  return chunks.filter((chunk) => chunk.trim());
}
