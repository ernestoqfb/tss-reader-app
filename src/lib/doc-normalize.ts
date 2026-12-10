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

/** Hijo de un contenedor: índice original y dónde cae (offset sin espacios). */
interface ChildSpan {
  j: number;
  pos: number;
  len: number;
}

const MIN_GAP_TEXT = 3; // chars sin espacios: hueco menor se ignora (el viejo filtraba ≤ 2)

/** Contenedores de un capítulo → hijos que cubren su texto, en orden. */
export function detectContainers(paragraphs: Paragraph[]): Map<number, ChildSpan[]> {
  const stripped = paragraphs.map((p) => strip(p.text));
  const containers = new Map<number, ChildSpan[]>();
  for (let i = 0; i < stripped.length - 1; i++) {
    const s = stripped[i];
    if (s.length < 3) continue;
    let acc = 0;
    let covered = 0;
    let misses = 0;
    const kids: ChildSpan[] = [];
    for (let j = i + 1; j < stripped.length && acc < s.length && misses < MAX_MISSES; j++) {
      const t = stripped[j];
      if (!t) continue;
      if (t.length >= s.length) {
        if (t === s && acc === 0 && s.length >= MIN_DUP_LEN) {
          containers.set(i, [{ j, pos: 0, len: s.length }]);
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
      kids.push({ j, pos, len: t.length });
    }
    if (containers.has(i)) continue;
    // ≥ 2 hijos: un contenedor de verdad envuelve varios bloques (el de un solo
    // bloque es el caso de duplicado exacto de arriba).
    if (kids.length >= 2 && covered >= s.length * MIN_COVERAGE && s.length - acc <= MAX_GAP) {
      containers.set(i, kids);
    }
  }
  return containers;
}

/** Índices (en el arreglo original) de los párrafos contenedor de un capítulo. */
export function findContainerParagraphs(paragraphs: Paragraph[]): Set<number> {
  return new Set(detectContainers(paragraphs).keys());
}

/** Texto original entre los offsets [a, b) contados SIN espacios. */
function sliceByStripped(text: string, a: number, b: number): string {
  let k = 0;
  let from = -1;
  let to = text.length;
  for (let x = 0; x < text.length; x++) {
    if (/\s/.test(text[x])) continue;
    if (k === a) from = x;
    k++;
    if (k === b) { to = x + 1; break; }
  }
  return from < 0 ? '' : text.slice(from, to).trim();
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

/** Chunk de `text` que contiene el offset (sin espacios) `at`. */
function chunkAt(text: string, at: number): number {
  const pieces = chunkTexts(text);
  let acc = 0;
  let k = 0;
  for (; k < pieces.length - 1; k++) {
    acc += strip(pieces[k]).length;
    if (acc > at) break;
  }
  return k;
}

/** Solo ePubs del extractor viejo pueden traer contenedores duplicados. PDFs y
 *  ePubs del extractor actual pasan intactos (no se arriesga texto real). */
export function needsNormalization(doc: ExtractedDoc): boolean {
  return doc.sourceType === 'epub' && !doc.extractorVersion;
}

/** Tramo del texto de un contenedor de nivel superior ya convertido en párrafo limpio. */
interface Tile {
  pos: number; // offset (sin espacios) dentro del texto del contenedor
  len: number;
  newIndex: number; // índice del párrafo limpio
}

// ── Reconstrucción por RECORRIDO del contenedor de nivel superior ───────────
// Para cada contenedor que no está dentro de otro, el tramo del capítulo que
// cubre (él, sus contenedores interiores y todas las hojas) se rearma
// recorriendo SU texto de inicio a fin: cada hoja se reconoce en su posición y
// todo texto entre hojas (listas, h4+, frases que el extractor viejo no sacó)
// se vuelve un párrafo propio. Así el orden es siempre el del documento y cada
// texto sale UNA sola vez, sin reglas de "insertar antes/después" que en
// anidados se desordenaban. Los contenedores interiores no se emiten: su texto
// ya está en el del exterior.
export function normalizeDoc(doc: ExtractedDoc): NormalizedDoc {
  const detected = needsNormalization(doc)
    ? doc.chapters.map((ch) => detectContainers(ch.paragraphs))
    : doc.chapters.map(() => new Map<number, ChildSpan[]>());
  const changed = detected.some((d) => d.size > 0);

  const newIndex: number[][] = [];
  // Por capítulo: contenedor → { contenedor de nivel superior, offset de su texto en el superior }.
  const placeByChapter: Map<number, { top: number; base: number }>[] = [];
  const tilesByChapter: Map<number, Tile[]>[] = [];

  const chapters: Chapter[] = doc.chapters.map((ch, c) => {
    const containers = detected[c];
    const n = ch.paragraphs.length;
    const idx = new Array<number>(n);
    const place = new Map<number, { top: number; base: number }>();
    const tilesMap = new Map<number, Tile[]>();
    placeByChapter.push(place);
    tilesByChapter.push(tilesMap);
    if (containers.size === 0) {
      for (let i = 0; i < n; i++) idx[i] = i;
      newIndex.push(idx);
      return ch;
    }
    const sp = ch.paragraphs.map((p) => strip(p.text));
    const nextNonEmpty = (m: number): number | undefined => {
      for (let x = m + 1; x < n; x++) if (sp[x]) return x;
      return undefined;
    };
    // ¿El párrafo m ENVUELVE al siguiente? (contenedor interior, aunque no
    // llegue al umbral de cobertura por traer listas propias).
    const wrapsNext = (m: number): boolean => {
      const nx = nextNonEmpty(m);
      return nx != null && sp[m].length > sp[nx].length && sp[m].includes(sp[nx]);
    };
    const out: Paragraph[] = [];
    let i = 0;
    while (i < n) {
      if (!containers.has(i)) {
        idx[i] = out.length;
        out.push(ch.paragraphs[i]);
        i++;
        continue;
      }
      const top = i;
      const s = sp[top];
      const total = s.length;
      const text = ch.paragraphs[top].text;
      const tiles: Tile[] = [];
      tilesMap.set(top, tiles);
      place.set(top, { top, base: 0 });
      const innerEnds: number[] = []; // fin (offset) de cada contenedor interior

      const emitGap = (a: number, b: number) => {
        if (b - a < MIN_GAP_TEXT) return;
        const gapText = sliceByStripped(text, a, b);
        if (strip(gapText).length < MIN_GAP_TEXT) return;
        tiles.push({ pos: a, len: b - a, newIndex: out.length });
        out.push({ id: `${ch.id}-gap-${top}-${a}`, text: gapText, chapterId: ch.id });
      };
      // Hueco [a, b), partido en el fin de cada contenedor interior: la cola de
      // un interior y la del exterior son párrafos distintos (y en orden).
      const pushGap = (a: number, b: number) => {
        let from = a;
        for (const e of [...innerEnds].sort((x, y) => x - y)) {
          if (e > from && e < b) {
            emitGap(from, e);
            from = e;
          }
        }
        emitGap(from, b);
      };
      const tileAt = (pos: number): number => {
        let best = tiles.length ? tiles[0].newIndex : out.length;
        for (const t of tiles) {
          if (t.pos <= pos) best = t.newIndex;
          else break;
        }
        return best;
      };
      const dups: Array<{ m: number; at: number }> = [];

      // Recorrido: cada párrafo que sigue se ubica en el texto del contenedor.
      let cur = 0;
      let m = top + 1;
      while (m < n) {
        const t = sp[m];
        if (!t) {
          idx[m] = out.length;
          m++;
          continue;
        }
        const at = s.indexOf(t, cur);
        if (at >= 0 && wrapsNext(m)) {
          // Contenedor interior: no se emite (su texto sale por sus hojas y
          // sus huecos); solo se registra dónde está y dónde termina.
          place.set(m, { top, base: at });
          innerEnds.push(at + t.length);
          m++;
          continue;
        }
        let limit = total;
        if (t.length < SHORT_LEN) {
          // Corto = ambiguo: solo vale antes de la siguiente hoja larga que sí
          // esté en el contenedor. Si la siguiente larga ya está FUERA, el
          // corto cierra la región: una frase con letras se toma como hoja del
          // contenedor (el extractor viejo sacaba cada <p> de adentro), pero un
          // separador sin letras ("***") se deja afuera, en su lugar.
          for (let r = m + 1; r < n && r < m + 20; r++) {
            const tr = sp[r];
            if (tr.length >= SHORT_LEN) {
              const p2 = s.indexOf(tr, cur);
              if (p2 >= 0) limit = p2;
              else if (!/[\p{L}\p{N}]/u.test(t)) limit = -1;
              break;
            }
          }
        }
        if (at >= 0 && at + t.length <= limit) {
          pushGap(cur, at);
          idx[m] = out.length;
          tiles.push({ pos: at, len: t.length, newIndex: out.length });
          out.push(ch.paragraphs[m]);
          cur = at + t.length;
          m++;
          continue;
        }
        const earlier = s.indexOf(t);
        if (earlier >= 0 && earlier < cur) {
          // Duplicado (el <div> de un solo <p>): su texto ya salió en un tramo.
          dups.push({ m, at: earlier });
          m++;
          continue;
        }
        break; // su texto ya no está en el contenedor: termina la región
      }
      pushGap(cur, total);
      for (const d of dups) idx[d.m] = tileAt(d.at);
      idx[top] = tileAt(0);
      for (const [x, pl] of place) {
        if (pl.top === top && x !== top) idx[x] = tileAt(pl.base);
      }
      i = m;
    }
    newIndex.push(idx);
    return {
      ...ch,
      paragraphs: out,
      totalCharacters: out.reduce((acc, p) => acc + p.text.length, 0),
    };
  });

  const cleanDoc: ExtractedDoc = !changed
    ? doc
    : {
        ...doc,
        chapters,
        totalCharacters: chapters.reduce((acc, ch) => acc + ch.totalCharacters, 0),
      };

  const clampPar = (c: number, i: number): number => {
    const max = (chapters[c]?.paragraphs.length ?? 1) - 1;
    return Math.max(0, Math.min(i, max));
  };

  const newParagraphIndex = (c: number, old: number): number => {
    const map = newIndex[c];
    if (!map || map.length === 0) return old;
    return clampPar(c, map[Math.max(0, Math.min(old, map.length - 1))] ?? old);
  };

  const remapPosition = (c: number, par: number, chunk = 0) => {
    const original = doc.chapters[c]?.paragraphs;
    const pl = placeByChapter[c]?.get(par);
    if (!original || !pl) {
      return { paragraph: newParagraphIndex(c, par), chunk };
    }
    // Estaba DENTRO de un contenedor: chunk → offset (sin espacios) en su
    // texto → offset en el texto del superior → tramo limpio que lo contiene.
    const pieces = chunkTexts(original[par].text);
    const k = Math.max(0, Math.min(chunk, pieces.length));
    const at = pl.base + strip(pieces.slice(0, k).join('')).length;
    const tiles = tilesByChapter[c]?.get(pl.top) ?? [];
    let best: Tile | undefined;
    for (const t of tiles) {
      if (t.pos <= at) best = t;
      else break;
    }
    if (!best) return { paragraph: newParagraphIndex(c, par), chunk: 0 };
    const within = Math.max(0, Math.min(at - best.pos, best.len - 1));
    const target = chapters[c]?.paragraphs[best.newIndex];
    return { paragraph: clampPar(c, best.newIndex), chunk: target ? chunkAt(target.text, within) : 0 };
  };

  return { doc: cleanDoc, changed, newParagraphIndex, remapPosition };
}
