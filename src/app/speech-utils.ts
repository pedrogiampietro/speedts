export function stripEmojis(text: string): string {
  return text.replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]/gu, " ");
}

export function isEmojiOnly(text: string): boolean {
  return text.trim().length > 0 && stripEmojis(text).replace(/\s+/gu, "").length === 0;
}

export function splitSpeechText(text: string, maxLength = 450): string[] {
  const chunks: string[] = [];
  let current = "";

  for (const word of text.trim().split(/\s+/u).filter(Boolean)) {
    if (word.length > maxLength) {
      if (current) chunks.push(current);
      current = "";
      let part = "";
      for (const character of Array.from(word)) {
        if (part.length + character.length > maxLength) {
          chunks.push(part);
          part = "";
        }
        part += character;
      }
      current = part;
      continue;
    }

    if (current && current.length + word.length + 1 > maxLength) {
      chunks.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }

  if (current) chunks.push(current);
  return chunks;
}
