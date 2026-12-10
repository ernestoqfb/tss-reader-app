import { chunkParagraph } from '../agents/chunker';
import type { Chapter, ExtractedDoc, Paragraph } from '../types';

// ── Párrafos CONTENEDOR duplicados (bug de extracción ePub, dic-2026) ─────────
// El extractor viejo tomaba `p, div, h1, h2, h3` con querySelectorAll, que
// incluye los <div> que ENVUELVEN el capítulo: su textContent es el capítulo
// entero. Resultado: un "párrafo 0" gigante (Deep Work cap. 8: 93 171 chars,
// 463 chunks) seguido del mismo texto párrafo por párrafo, y el % a la mitad
// porque el texto contaba doble. El extractor ya no los genera; esto limpia los
// libros importados antes, al abrirlos (en memoria: el guardado no se toca).
//
// Regla CONSERVADORA (verificable): un párrafo es contenedor solo si su texto
// es EXACTAMENTE la concatenación, en orden y contigua, de los párrafos que le
// siguen — que a su vez pueden ser contenedores (anidados) — con tolerancia de
// GAP_TOL caracteres por hueco (lo que el extractor viejo descartaba: ≤ 2).
// Si no cuadra exacto, NO se toca nada. Así la limpieza solo QUITA contenedores:
// no inventa párrafos, no reordena, no pierde ni repite texto, y nunca toca un
// párrafo que no esté dentro de un contenedor. Un capítulo que no cuadre queda
// como antes (el karaoke ya funciona igual en párrafos grandes).
//
// OJO — contrato con LibraryEntry.paragraphLayout (= 2): cambiar QUÉ se quita
// cambia el "espacio limpio". Si ya se publicó, hay que subir la versión de
// layout y mapear desde la anterior.

const strip = (s: string): string => s.replace(/\s+/g, '');
const GAP_TOL = 2; // chars sin espacios tolerados por hueco (el viejo filtraba ≤ 2)
// Contenedor de un solo hijo = duplicado exacto (<div> de un solo <p>). Solo si
// es largo: un "—¿Qué?" o un estribillo repetido a propósito se respeta.
const MIN_DUP_LEN = 40; // chars sin espacios

interface ExactParse {
  end: number; // último índice que abarca
  kids: number; // hijos directos
  inner: Map<number, number>; // contenedor interior → offset en el texto de ESTE
  leaves: Map<number, number>; // hoja → offset en el texto de ESTE
}

// FUERA de un contenedor (nivel superior): el <div> que envuelve el capítulo
// es SIEMPRE el primer párrafo del capítulo en el extractor viejo; en otra
// posición se exige tamaño. Así una línea de resumen/índice/estribillo que por
// azar iguala a las siguientes ("Uno. Dos." + "Uno." + "Dos.") se respeta, y
// las portadillas cortas ("Part 1" + "The Idea") sí se limpian.
const MIN_TOP_LEN = 200; // chars sin espacios
// Un duplicado de UN hijo en nivel superior (sin padre que verifique) solo se
// quita si es el primero del capítulo: a media página puede ser un estribillo
// o epígrafe repetido a propósito.
// Se cuentan las HOJAS que cubre (no los hijos directos): un <div> cuyo único
// hijo es otro <div> con varios <p> es un envoltorio de capítulo, no un
// duplicado de un párrafo.
const isContainer = (p: ExactParse, text: string, firstOfChapter: boolean): boolean =>
  (p.leaves.size >= 2 && (firstOfChapter || text.length >= MIN_TOP_LEN)) ||
  (p.leaves.size === 1 && firstOfChapter && text.length >= MIN_DUP_LEN);

/** ¿El párrafo m es exactamente sus siguientes párrafos concatenados? */
function parseExact(sp: string[], m: number, depth = 0): ExactParse | null {
  const s = sp[m];
  if (!s || s.length < 3 || depth > 16) return null;
  const inner = new Map<number, number>();
  const leaves = new Map<number, number>();
  let cur = 0;
  let x = m + 1;
  let kids = 0;
  while (s.length - cur > GAP_TOL) {
    while (x < sp.length && !sp[x]) x++;
    if (x >= sp.length) return null;
    const t = sp[x];
    let at = -1;
    for (let g = 0; g <= GAP_TOL && cur + g < s.length; g++) {
      if (s.startsWith(t, cur + g)) {
        at = cur + g;
        break;
      }
    }
    if (at < 0) return null;
    kids++;
    // ¿El hijo es a su vez contenedor (también si es IDÉNTICO: <div><div><p>
    // deja copias seguidas)? DENTRO de un contenedor se acepta de cualquier
    // tamaño — el texto del padre ya verifica la coincidencia — salvo que el
    // padre REPITA ese texto justo después: entonces el siguiente párrafo es
    // una repetición genuina ("—¿Qué?" / "—¿Qué?"), no un duplicado.
    const sub = parseExact(sp, x, depth + 1);
    let next = x + 1;
    while (next < sp.length && !sp[next]) next++;
    const genuineRepeat = sub != null && next < sp.length && s.startsWith(sp[next], at + t.length);
    if (sub && !genuineRepeat) {
      inner.set(x, at);
      for (const [k, v] of sub.inner) inner.set(k, at + v);
      for (const [k, v] of sub.leaves) leaves.set(k, at + v);
      x = sub.end + 1;
    } else {
      leaves.set(x, at);
      x++;
    }
    cur = at + t.length;
  }
  if (kids === 0) return null;
  return { end: x - 1, kids, inner, leaves };
}

/** Índices (en el arreglo original) de los párrafos contenedor de un capítulo. */
export function findContainerParagraphs(paragraphs: Paragraph[]): Set<number> {
  const sp = paragraphs.map((p) => strip(p.text));
  const out = new Set<number>();
  for (let i = 0; i < sp.length; ) {
    const p = parseExact(sp, i);
    if (p && isContainer(p, sp[i], i === 0)) {
      out.add(i);
      for (const k of p.inner.keys()) out.add(k);
      i = p.end + 1;
    } else {
      i++;
    }
  }
  return out;
}

export interface NormalizedDoc {
  doc: ExtractedDoc;
  changed: boolean;
  /** Índice nuevo de un párrafo (un contenedor → la primera hoja que cubre). */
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
 *  ePubs del extractor actual pasan intactos. */
export function needsNormalization(doc: ExtractedDoc): boolean {
  return doc.sourceType === 'epub' && !doc.extractorVersion;
}

interface Region {
  top: number;
  base: number; // offset del texto de este contenedor dentro del superior
}
interface LeafAt {
  pos: number; // offset en el texto del contenedor superior
  newIndex: number;
}

export function normalizeDoc(doc: ExtractedDoc): NormalizedDoc {
  const active = needsNormalization(doc);
  let changed = false;
  const newIndex: number[][] = [];
  const regionsByChapter: Map<number, Region>[] = [];
  const leavesByChapter: Map<number, LeafAt[]>[] = [];

  const chapters: Chapter[] = doc.chapters.map((ch) => {
    const n = ch.paragraphs.length;
    const idx = new Array<number>(n);
    const regions = new Map<number, Region>();
    const leavesByTop = new Map<number, LeafAt[]>();
    regionsByChapter.push(regions);
    leavesByChapter.push(leavesByTop);
    const sp = active ? ch.paragraphs.map((p) => strip(p.text)) : [];
    const out: Paragraph[] = [];
    for (let i = 0; i < n; ) {
      const parse = active ? parseExact(sp, i) : null;
      if (!parse || !isContainer(parse, sp[i], i === 0)) {
        idx[i] = out.length;
        out.push(ch.paragraphs[i]);
        i++;
        continue;
      }
      // Contenedor de nivel superior: se emiten solo sus hojas, en su orden.
      const top = i;
      const leafList: LeafAt[] = [];
      leavesByTop.set(top, leafList);
      regions.set(top, { top, base: 0 });
      for (const [k, base] of parse.inner) regions.set(k, { top, base });
      for (let x = top; x <= parse.end; x++) {
        idx[x] = out.length; // contenedor → la hoja que le sigue
        const pos = parse.leaves.get(x);
        if (pos == null) continue;
        leafList.push({ pos, newIndex: out.length });
        out.push(ch.paragraphs[x]);
      }
      changed = true;
      i = parse.end + 1;
    }
    newIndex.push(idx);
    if (out.length === n) return ch;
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
    const region = regionsByChapter[c]?.get(par);
    if (!original || !region) {
      return { paragraph: newParagraphIndex(c, par), chunk };
    }
    // Estaba DENTRO de un contenedor: chunk → offset (sin espacios) en su
    // texto → offset en el superior → hoja que lo contiene (posición exacta).
    const pieces = chunkTexts(original[par].text);
    const k = Math.max(0, Math.min(chunk, pieces.length));
    const at = region.base + strip(pieces.slice(0, k).join('')).length;
    const leaves = leavesByChapter[c]?.get(region.top) ?? [];
    let best: LeafAt | undefined;
    for (const l of leaves) {
      if (l.pos <= at) best = l;
      else break;
    }
    if (!best) return { paragraph: newParagraphIndex(c, par), chunk: 0 };
    const target = chapters[c]?.paragraphs[best.newIndex];
    return { paragraph: clampPar(c, best.newIndex), chunk: target ? chunkAt(target.text, at - best.pos) : 0 };
  };

  return { doc: cleanDoc, changed, newParagraphIndex, remapPosition };
}
