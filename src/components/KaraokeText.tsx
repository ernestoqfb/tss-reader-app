import { useMemo } from 'react';
import { useKaraoke } from '../hooks/useKaraoke';
import { tokenize } from '../lib/tokenizer';
import type { Paragraph } from '../types';

interface KaraokeTextProps {
  paragraph: Paragraph;
  /**
   * ¿Es este el párrafo posicionado actualmente? Solo el actual resalta palabra.
   * Se deriva en ReaderView desde chapterIndex/paragraphIndex del store.
   */
  isCurrent?: boolean;
}

export function KaraokeText({ paragraph, isCurrent = true }: KaraokeTextProps) {
  const { wordIndex: rawWordIndex, isActive } = useKaraoke(paragraph.id, isCurrent);
  // Tokenizar en cada palabra re-escaneaba el párrafo completo ~3 veces/s.
  const tokens = useMemo(() => tokenize(paragraph.text), [paragraph.text]);
  // Red de seguridad: un índice fuera de rango dejaba el párrafo SIN palabra
  // resaltada (y el seguimiento fino sin ancla). Se fija a la última palabra.
  const wordIndex = Math.min(rawWordIndex, Math.max(0, tokens.length - 1));

  // NOTA: el auto-scroll ya NO vive aquí. Antes KaraokeText hacía
  // scrollIntoView por PALABRA en cada tick, lo que peleaba con el auto-scroll
  // por párrafo del ReaderView y con el guard de scroll manual (~3s). El
  // scroll para mantener visible el contenido activo se centraliza en
  // ReaderView a nivel de párrafo.

  // Render text with word spans
  let charCursor = 0;
  return (
    <div className="karaoke-text">
      {tokens.map((token) => {
        // Render text between tokens (whitespace)
        const gap = paragraph.text.slice(charCursor, token.charStart);
        charCursor = token.charEnd;
        // Modo Barrido: palabras ya leídas en accent; la actual en accent con
        // subrayado (box-shadow inset); las no leídas heredan el color del texto.
        const isCurrentWord = isActive && token.wordIndex === wordIndex;
        const isReadWord = isActive && token.wordIndex < wordIndex;
        const cls = `kw${isCurrentWord ? ' kw-current' : isReadWord ? ' kw-read' : ''}`;
        return (
          <span key={token.wordIndex}>
            {gap}
            <span data-word={token.wordIndex} className={cls}>
              {paragraph.text.slice(token.charStart, token.charEnd)}
            </span>
          </span>
        );
      })}
      {paragraph.text.slice(charCursor)}
    </div>
  );
}
