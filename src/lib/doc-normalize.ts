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

/** Tramo de un contenedor en el doc limpio: un hijo, o un hueco rescatado. */
type Segment =
  | { kind: 'child'; j: number; pos: number; len: number }
  | { kind: 'gap'; pos: number; len: number; newIndex: number };

export function normalizeDoc(doc: ExtractedDoc): NormalizedDoc {
  const detected = needsNormalization(doc)
    ? doc.chapters.map((ch) => detectContainers(ch.paragraphs))
    : doc.chapters.map(() => new Map<number, ChildSpan[]>());
  const changed = detected.some((d) => d.size > 0);

  // Por capítulo: párrafos limpios, índice nuevo de cada original y los tramos
  // de cada contenedor. El texto que SOLO estaba en el contenedor (listas,
  // h4+, que el extractor viejo no sacaba como párrafo) se rescata como
  // párrafo propio en su lugar: quitar el contenedor no debe silenciar nada.
  const newIndex: number[][] = [];
  const segmentsByChapter: Map<number, Segment[]>[] = [];
  const chapters: Chapter[] = doc.chapters.map((ch, c) => {
    const containers = detected[c];
    const out: Paragraph[] = [];
    const idx = new Array<number>(ch.paragraphs.length);
    const segs = new Map<number, Segment[]>();
    segmentsByChapter.push(segs);
    if (containers.size === 0) {
      for (let i = 0; i < ch.paragraphs.length; i++) idx[i] = i;
      newIndex.push(idx);
      return ch;
    }
    // Huecos a insertar ANTES de un párrafo original (o DESPUÉS de una hoja).
    type Gap = { text: string; owner: number; pos: number; len: number };
    const before = new Map<number, Gap[]>();
    const after = new Map<number, Gap[]>();
    // Párrafos conservados que NO son hijos pero cuyo texto cae dentro de un
    // hueco (p. ej. una frase corta tras una lista, que la detección dejó como
    // miss): parten el hueco y se registran como tramos para la reubicación.
    const extraKids = new Map<number, ChildSpan[]>();
    const strippedPars = ch.paragraphs.map((p) => strip(p.text));
    const lastLeafOf = (j: number): number => {
      let x = j;
      for (let guard = 0; containers.has(x) && guard < 16; guard++) {
        const inner = containers.get(x)!;
        x = inner[inner.length - 1].j;
      }
      return x;
    };
    for (const [i, kids] of containers) {
      const text = ch.paragraphs[i].text;
      const sI = strippedPars[i];
      const total = sI.length;
      const extras: ChildSpan[] = [];
      extraKids.set(i, extras);
      const add = (map: Map<number, Gap[]>, key: number, a: number, b: number) => {
        if (b - a < MIN_GAP_TEXT) return;
        const gapText = sliceByStripped(text, a, b);
        if (strip(gapText).length < MIN_GAP_TEXT) return;
        const list = map.get(key) ?? [];
        list.push({ text: gapText, owner: i, pos: a, len: b - a });
        map.set(key, list);
      };
      // Hueco [a, b) que precede al índice `keyEnd`; los párrafos sueltos entre
      // jFrom y keyEnd con texto DENTRO del hueco lo parten (sin duplicarlos).
      const addSplit = (keyEnd: number, a: number, b: number, jFrom: number) => {
        let cur = a;
        for (let m = jFrom; m < keyEnd; m++) {
          if (containers.has(m)) continue;
          const t = strippedPars[m];
          if (!t) continue;
          const at = sI.indexOf(t, cur);
          if (at < 0 || at + t.length > b) continue;
          add(before, m, cur, at);
          extras.push({ j: m, pos: at, len: t.length });
          cur = at + t.length;
        }
        add(before, keyEnd, cur, b);
      };
      let cursor = 0;
      let prevLeaf = i;
      for (const k of kids) {
        addSplit(k.j, cursor, k.pos, prevLeaf + 1);
        cursor = Math.max(cursor, k.pos + k.len);
        prevLeaf = lastLeafOf(k.j);
      }
      // Hueco final: tras la ÚLTIMA HOJA (en anidados, la del hijo interior),
      // partido también por párrafos sueltos que le sigan y caigan dentro.
      let anchor = prevLeaf;
      let cur = cursor;
      for (let m = prevLeaf + 1; m < ch.paragraphs.length && m <= prevLeaf + 50; m++) {
        if (containers.has(m)) break;
        const t = strippedPars[m];
        if (!t) continue;
        const at = sI.indexOf(t, cur);
        if (at < 0 || at + t.length > total) break;
        add(before, m, cur, at);
        extras.push({ j: m, pos: at, len: t.length });
        cur = at + t.length;
        anchor = m;
      }
      add(after, anchor, cur, total);
    }
    // Orden de documento cuando varios contenedores dejan hueco en el MISMO
    // punto: antes de un párrafo, primero el del exterior (índice menor); tras
    // una hoja, primero el del interior (su texto termina antes que el del
    // exterior que lo envuelve).
    for (const list of before.values()) list.sort((x, y) => x.owner - y.owner);
    for (const list of after.values()) list.sort((x, y) => y.owner - x.owner);
    const gapIndex = new Map<string, number>(); // `${owner}:${pos}` → índice nuevo
    const emitGaps = (list?: Array<{ text: string; owner: number; pos: number; len: number }>) => {
      for (const g of list ?? []) {
        gapIndex.set(`${g.owner}:${g.pos}`, out.length);
        out.push({ id: `${ch.id}-gap-${g.owner}-${g.pos}`, text: g.text, chapterId: ch.id });
      }
    };
    for (let i = 0; i < ch.paragraphs.length; i++) {
      emitGaps(before.get(i));
      idx[i] = out.length;
      if (!containers.has(i)) out.push(ch.paragraphs[i]);
      emitGaps(after.get(i));
    }
    // Tramos ordenados de cada contenedor (hijos + huecos rescatados).
    for (const [i, kids] of containers) {
      const list: Segment[] = [...kids, ...(extraKids.get(i) ?? [])].map((k) => ({ kind: 'child' as const, ...k }));
      for (const m of [before, after]) {
        for (const gs of m.values()) {
          for (const g of gs) {
            if (g.owner !== i) continue;
            const ni = gapIndex.get(`${g.owner}:${g.pos}`);
            if (ni != null) list.push({ kind: 'gap', pos: g.pos, len: g.len, newIndex: ni });
          }
        }
      }
      list.sort((a, b) => a.pos - b.pos);
      segs.set(i, list);
    }
    newIndex.push(idx);
    return {
      ...ch,
      paragraphs: out,
      totalCharacters: out.reduce((n, p) => n + p.text.length, 0),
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
    if (!map || map.length === 0) return old;
    return clampPar(c, map[Math.max(0, Math.min(old, map.length - 1))] ?? old);
  };

  /** Offset (sin espacios) dentro del contenedor `i` → párrafo limpio + offset en él. */
  const locateInContainer = (c: number, i: number, at: number, depth = 0): { paragraph: number; at: number } => {
    const segs = segmentsByChapter[c]?.get(i) ?? [];
    let best: Segment | undefined;
    for (const sg of segs) {
      if (sg.pos <= at) best = sg;
      else break;
    }
    if (!best) return { paragraph: newParagraphIndex(c, i), at: 0 };
    const within = Math.max(0, Math.min(at - best.pos, best.len - 1));
    if (best.kind === 'gap') return { paragraph: clampPar(c, best.newIndex), at: within };
    // Hijo que a su vez es contenedor (anidado): bajar un nivel.
    if (segmentsByChapter[c]?.has(best.j) && depth < 8) return locateInContainer(c, best.j, within, depth + 1);
    return { paragraph: newParagraphIndex(c, best.j), at: within };
  };

  const remapPosition = (c: number, par: number, chunk = 0) => {
    const original = doc.chapters[c]?.paragraphs;
    if (!original || !segmentsByChapter[c]?.has(par)) {
      return { paragraph: newParagraphIndex(c, par), chunk };
    }
    // Estaba DENTRO del contenedor: el chunk se vuelve un offset de caracteres
    // (sin espacios) y se ubica por la posición EXACTA de cada hijo/hueco.
    const pieces = chunkTexts(original[par].text);
    const k = Math.max(0, Math.min(chunk, pieces.length));
    const at = strip(pieces.slice(0, k).join('')).length;
    const loc = locateInContainer(c, par, at);
    const target = chapters[c]?.paragraphs[loc.paragraph];
    return { paragraph: loc.paragraph, chunk: target ? chunkAt(target.text, loc.at) : 0 };
  };

  return { doc: cleanDoc, changed, newParagraphIndex, remapPosition };
}
