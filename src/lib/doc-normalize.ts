import { chunkParagraph } from '../agents/chunker';
import type { Chapter, ExtractedDoc, Paragraph } from '../types';

// ── Párrafos CONTENEDOR duplicados (bug de extracción ePub, dic-2026) ─────────
// El extractor viejo tomaba `p, div, h1, h2, h3` con querySelectorAll, que
// incluye los <div> que ENVUELVEN el capítulo: su textContent es el capítulo
// entero. Resultado: un "párrafo 0" gigante (Deep Work cap. 8: 93 150 chars,
// 463 chunks) seguido del mismo texto párrafo por párrafo, y el % a la mitad
// porque el texto contaba doble. El extractor ya no los genera; esto limpia los
// libros importados antes, al abrirlos.
//
// Un párrafo es contenedor si los párrafos que le siguen aparecen DENTRO de
// él, en orden, y cubren casi todo su texto (comparando sin espacios: el
// textContent del <div> pega los <p> con saltos variables). "Casi" porque el
// extractor viejo descartaba parte del texto del <div> (listas, encabezados
// h4+, fragmentos ≤ 2 chars) y porque un <div> que envuelve un solo <p> deja
// ese texto DUPLICADO en párrafos consecutivos (se salta el duplicado).

// OJO — contrato con LibraryEntry.paragraphLayout (= 2): cualquier cambio a
// estas reglas que altere QUÉ párrafos se quitan cambia el "espacio limpio".
// Si ya se publicó, hay que subir la versión de layout y mapear desde la
// anterior; si no, posiciones y notas guardadas quedarían corridas.

const strip = (s: string): string => s.replace(/\s+/g, '');
const MIN_COVERAGE = 0.85; // fracción del contenedor que deben cubrir sus hijos
const MAX_GAP = 2000; // chars (sin espacios) tolerados entre hijos / al final
const MAX_MISSES = 40; // párrafos seguidos no encontrados antes de rendirse
const SHORT_LEN = 40; // un hijo más corto que esto es ambiguo…
const SHORT_GAP = 200; // …y solo cuenta si aparece a menos de esto del cursor
// Dos párrafos idénticos seguidos = <div> que envolvía un solo <p> en el
// extractor viejo. Solo si son largos: un "—¿Qué?" o un estribillo repetido
// a propósito es corto y se respeta. (El doc limpio vive solo en memoria: el
// guardado queda intacto, así que un falso positivo no borra texto.)
const MIN_DUP_LEN = 40; // chars sin espacios

/** Índices (en el arreglo original) de los párrafos contenedor de un capítulo. */
export function findContainerParagraphs(paragraphs: Paragraph[]): Set<number> {
  const stripped = paragraphs.map((p) => strip(p.text));
  const containers = new Set<number>();
  for (let i = 0; i < stripped.length - 1; i++) {
    const s = stripped[i];
    if (s.length < 3) continue;
    let acc = 0;
    let covered = 0;
    let children = 0;
    let misses = 0;
    for (let j = i + 1; j < stripped.length && acc < s.length && misses < MAX_MISSES; j++) {
      const t = stripped[j];
      if (!t) continue;
      if (t.length >= s.length) {
        if (t === s && acc === 0 && s.length >= MIN_DUP_LEN) {
          containers.add(i);
        }
        break;
      }
      const pos = s.indexOf(t, acc);
      // Un texto corto ("Notas", "• Leer.") puede aparecer por casualidad MÁS
      // ADELANTE: solo cuenta si está pegado a donde vamos; si no, es un miss.
      if (pos < 0 || (t.length < SHORT_LEN && pos - acc > SHORT_GAP)) {
        // Ya cubierto: hoja de un contenedor INTERIOR que ya se contó (o su
        // duplicado). No es un miss — sin esto, un contenedor exterior que
        // envuelve otros contenedores se rendía tras MAX_MISSES hojas.
        const earlier = s.indexOf(t);
        if (earlier >= 0 && earlier < acc) continue;
        misses++;
        continue;
      }
      if (pos - acc > MAX_GAP) break;
      misses = 0;
      covered += t.length;
      acc = pos + t.length;
      children++;
    }
    // ≥ 2 hijos: un contenedor de verdad envuelve varios bloques (el de un solo
    // bloque es el caso de duplicado exacto de arriba).
    if (children >= 2 && covered >= s.length * MIN_COVERAGE && s.length - acc <= MAX_GAP) {
      containers.add(i);
    }
  }
  return containers;
}

export interface NormalizedDoc {
  doc: ExtractedDoc;
  changed: boolean;
  /** Índice nuevo de un párrafo NO removido (o del primer párrafo que cubre a uno removido). */
  newParagraphIndex: (chapter: number, oldParagraph: number) => number;
  /** Reubica una posición de lectura (con chunk intra-párrafo) al documento limpio. */
  remapPosition: (chapter: number, paragraph: number, chunk?: number) => { paragraph: number; chunk: number };
}

/** Chunks de un texto (las fronteras dependen solo del texto, no de voz/velocidad). */
function chunkTexts(text: string): string[] {
  const r = chunkParagraph({
    paragraphId: 'remap',
    paragraphText: text,
    voiceId: 'es-MX-DaliaNeural',
    speed: 1,
    maxChunkChars: 250,
    strategy: 'sentence',
  });
  return r.success ? r.data.chunks.map((c) => c.text) : [text];
}

/** Solo ePubs del extractor viejo pueden traer contenedores duplicados. PDFs y
 *  ePubs del extractor actual pasan intactos (no se arriesga texto real). */
export function needsNormalization(doc: ExtractedDoc): boolean {
  return doc.sourceType === 'epub' && !doc.extractorVersion;
}

export function normalizeDoc(doc: ExtractedDoc): NormalizedDoc {
  const removedByChapter = needsNormalization(doc)
    ? doc.chapters.map((ch) => findContainerParagraphs(ch.paragraphs))
    : doc.chapters.map(() => new Set<number>());
  const changed = removedByChapter.some((r) => r.size > 0);

  // newIndex[c][old] = índice en el capítulo limpio del primer párrafo
  // conservado en posición >= old (para removidos: el que lo sigue).
  const newIndex = doc.chapters.map((ch, c) => {
    const removed = removedByChapter[c];
    const out = new Array<number>(ch.paragraphs.length);
    let kept = 0;
    for (let i = 0; i < ch.paragraphs.length; i++) {
      out[i] = kept;
      if (!removed.has(i)) kept++;
    }
    return out;
  });

  const chapters: Chapter[] = !changed
    ? doc.chapters
    : doc.chapters.map((ch, c) => {
        const removed = removedByChapter[c];
        if (removed.size === 0) return ch;
        const paragraphs = ch.paragraphs.filter((_, i) => !removed.has(i));
        return {
          ...ch,
          paragraphs,
          totalCharacters: paragraphs.reduce((n, p) => n + p.text.length, 0),
        };
      });

  const cleanDoc: ExtractedDoc = !changed
    ? doc
    : {
        ...doc,
        chapters,
        totalCharacters: chapters.reduce((n, ch) => n + ch.totalCharacters, 0),
      };

  const clampPar = (c: number, i: number): number => {
    const max = (chapters[c]?.paragraphs.length ?? 1) - 1;
    return Math.max(0, Math.min(i, max));
  };

  const newParagraphIndex = (c: number, old: number): number => {
    const map = newIndex[c];
    if (!map) return old;
    return clampPar(c, map[Math.max(0, Math.min(old, map.length - 1))] ?? old);
  };

  const remapPosition = (c: number, par: number, chunk = 0) => {
    const removed = removedByChapter[c];
    const original = doc.chapters[c]?.paragraphs;
    if (!removed || !original || !removed.has(par)) {
      return { paragraph: newParagraphIndex(c, par), chunk };
    }
    // Estaba DENTRO del contenedor: se busca el texto del chunk donde iba en
    // los párrafos conservados que le siguen (por texto, no por conteo: el
    // contenedor trae texto que no está en ningún párrafo conservado).
    // Chunk 0 = inicio del contenedor = inicio del primer párrafo conservado.
    if (chunk <= 0) return { paragraph: newParagraphIndex(c, par), chunk: 0 };
    const pieces = chunkTexts(original[par].text);
    const startAt = Math.max(0, Math.min(chunk, pieces.length - 1));
    for (let k = startAt; k < Math.min(pieces.length, startAt + 3); k++) {
      const needle = strip(pieces[k]).slice(0, 32);
      if (needle.length < 8) continue;
      for (let j = par + 1; j < original.length; j++) {
        if (removed.has(j)) continue;
        const sj = strip(original[j].text);
        const at = sj.indexOf(needle);
        if (at < 0) continue;
        // Chunk del párrafo destino que contiene ese punto.
        const childPieces = chunkTexts(original[j].text);
        let acc = 0;
        let ck = 0;
        for (; ck < childPieces.length - 1; ck++) {
          acc += strip(childPieces[ck]).length;
          if (acc > at) break;
        }
        return { paragraph: newParagraphIndex(c, j), chunk: ck };
      }
    }
    // Sin coincidencia: inicio del primer párrafo conservado tras el contenedor.
    return { paragraph: newParagraphIndex(c, par), chunk: 0 };
  };

  return { doc: cleanDoc, changed, newParagraphIndex, remapPosition };
}
