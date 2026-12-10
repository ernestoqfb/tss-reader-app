import ePub from 'epubjs';
import type { Chapter, Paragraph } from '../types';

/* eslint-disable @typescript-eslint/no-explicit-any */

export async function extractEPub(
  file: File
): Promise<{ title: string; author?: string; chapters: Chapter[]; coverDataUrl?: string }> {
  const arrayBuffer = await file.arrayBuffer();

  // Un ePub es un ZIP: valida la firma PK\x03\x04 ANTES de dárselo a epubjs —
  // con un archivo que no es zip (descarga corrupta, .mobi renombrado, HTML de
  // una página de error) epubjs se queda colgado para siempre en book.ready y
  // la UI muere en "Procesando…" sin error.
  const magic = new Uint8Array(arrayBuffer.slice(0, 4));
  if (!(magic[0] === 0x50 && magic[1] === 0x4b && magic[2] === 0x03 && magic[3] === 0x04)) {
    throw new Error('Invalid ePub: el archivo no es un ZIP válido (¿descarga corrupta o formato renombrado?)');
  }

  const book = ePub(arrayBuffer);

  // Wait for book to be fully loaded — con tope: si epubjs se atora con una
  // estructura interna rara, mejor un error accionable que un spinner eterno.
  let readyTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      book.ready,
      new Promise((_, rej) => {
        readyTimeout = setTimeout(
          () => rej(new Error('Invalid ePub: la estructura interna no se pudo leer (timeout)')),
          30_000,
        );
      }),
    ]);
  } catch (e) {
    // B11: al vencer el timeout, epubjs queda con recursos/listeners colgando;
    // los liberamos (best-effort) antes de propagar para no fugar memoria en
    // cada import fallido.
    try {
      book.destroy();
    } catch {
      // ya destruido o a medio construir: nada que hacer
    }
    throw e;
  } finally {
    // B11: tras éxito (o error) cancela el timer pendiente — si no, sobrevive
    // 30 s reteniendo el closure de rechazo.
    clearTimeout(readyTimeout);
  }

  const title = book.packaging?.metadata?.title || file.name.replace(/\.epub$/i, '');
  const author = book.packaging?.metadata?.creator;

  const coverDataUrl = await extractCoverDataUrl(book);

  const chapters: Chapter[] = [];

  // epubjs types are incomplete — cast spine to access spineItems array
  const spine: any = book.spine;
  let items: any[] = spine.spineItems || [];

  // Fallback: try each() method if spineItems is empty
  if (items.length === 0 && typeof spine.each === 'function') {
    const collected: any[] = [];
    spine.each((item: any) => collected.push(item));
    items = collected;
  }

  if (items.length === 0) {
    book.destroy();
    return { title, author, chapters, coverDataUrl };
  }

  // Recolecta párrafos crudos por si el spine no produce capítulos (edge
  // case: EPUB sin estructura de capítulos detectable) para armar un
  // capítulo único "Contenido" al final.
  const fallbackParagraphTexts: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item?.href) continue;

    try {
      // item.load() puede devolver un Document O un elemento suelto
      // (HTMLHtmlElement) según cómo epubjs parseó el capítulo — con
      // .html (no .xhtml) suele llegar el elemento, sin .body ni
      // .documentElement. Ambos soportan querySelectorAll/textContent.
      const doc: any = await item.load(book.load.bind(book));
      if (!doc) continue;

      const body = doc.body || doc.documentElement || (typeof doc.querySelectorAll === 'function' ? doc : null);
      if (!body) {
        item.unload?.();
        continue;
      }

      // El título se captura ANTES de podar, porque <title> vive en <head>
      const chapterTitle =
        doc.querySelector('h1, h2, h3, title')?.textContent?.trim() || `Capítulo ${i + 1}`;

      stripNonContent(doc);

      // Bloques "hoja" en orden de documento. Antes: querySelectorAll('p, div,
      // h1, h2, h3') tomaba también los <div> CONTENEDORES, cuyo textContent es
      // el capítulo entero → un párrafo gigante duplicado al inicio de cada
      // capítulo (Deep Work cap. 8: 93k chars) y el % contado doble.
      const blockTexts = collectBlockTexts(body);
      let paraTexts: string[];

      // Con AL MENOS un elemento de bloque real se usan los bloques (aunque
      // sea uno solo: un capítulo = un <p> largo no debe partirse por saltos
      // de línea del código fuente). El respaldo por \n queda para capítulos
      // sin ningún bloque (texto suelto en <body>, separado por saltos).
      const hasBlocks =
        typeof body.querySelector === 'function' && body.querySelector(BLOCK_SELECTOR) != null;
      if (hasBlocks && blockTexts.length > 0) {
        paraTexts = blockTexts;
      } else {
        // Fallback: get all text and split by newlines
        const text = body.textContent || '';
        paraTexts = text
          .split(/\n+/)
          .map((p: string) => p.trim())
          .filter((p: string) => p.length > 2);
      }

      if (paraTexts.length === 0) {
        item.unload?.();
        continue;
      }

      fallbackParagraphTexts.push(...paraTexts);

      const paragraphs: Paragraph[] = paraTexts.map((paraText: string, j: number) => ({
        id: `epub-p-${i}-${j}`,
        text: paraText,
        chapterId: `epub-ch-${i}`,
      }));

      chapters.push({
        id: `epub-ch-${i}`,
        title: chapterTitle,
        paragraphs,
        index: i + 1,
        totalCharacters: paragraphs.reduce((sum, p) => sum + p.text.length, 0),
      });

      item.unload?.();
    } catch {
      // El item falló con el flujo normal (item.load) — intenta un
      // book.load directo sobre el href como último recurso para no
      // perder texto que sí existe en el archivo.
      try {
        const doc: any = await book.load(item.href);
        if (doc) {
          stripNonContent(doc);
          const body = doc.body || doc.documentElement || (typeof doc.querySelectorAll === 'function' ? doc : null);
          const text: string = body?.textContent || '';
          const texts = text
            .split(/\n+/)
            .map((p: string) => p.trim())
            .filter((p: string) => p.length > 2);
          fallbackParagraphTexts.push(...texts);
        }
      } catch {
        // Verdaderamente ilegible — se ignora.
      }
      continue;
    }
  }

  // Edge case: el spine se iteró pero no se detectaron capítulos
  // (chapters.length === 0), aunque sí se pudo extraer texto de algún
  // lado. El spec exige no perder ese contenido: se arma un capítulo
  // único "Contenido" con todos los párrafos recolectados.
  if (chapters.length === 0 && fallbackParagraphTexts.length > 0) {
    const paragraphs: Paragraph[] = fallbackParagraphTexts.map((paraText, j) => ({
      id: `epub-p-0-${j}`,
      text: paraText,
      chapterId: 'epub-ch-0',
    }));

    chapters.push({
      id: 'epub-ch-0',
      title: 'Contenido',
      paragraphs,
      index: 1,
      totalCharacters: paragraphs.reduce((sum, p) => sum + p.text.length, 0),
    });
  }

  book.destroy();
  return { title, author, chapters, coverDataUrl };
}

// Etiquetas de bloque: cada una es un párrafo SI no contiene otros bloques; si
// los contiene es un contenedor y se desciende (su texto ya está en los hijos).
const BLOCK_TAGS = [
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'section',
  'article', 'aside', 'header', 'footer', 'figure', 'figcaption', 'pre', 'dd', 'dt',
  'td', 'th', 'ul', 'ol', 'dl', 'table', 'tbody', 'thead', 'tr', 'nav', 'main',
];
const BLOCK_SET = new Set(BLOCK_TAGS);
// Bloques que SON un párrafo (no se parten por saltos de línea del fuente).
const PARAGRAPH_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'dt', 'dd', 'td', 'th', 'figcaption', 'blockquote']);
const BLOCK_SELECTOR = BLOCK_TAGS.join(',');

/**
 * Textos de párrafo en orden de documento: cada bloque SIN bloques adentro es un
 * párrafo; el texto suelto entre bloques (dentro de un contenedor) también, para
 * no perderlo. Nunca emite el textContent de un contenedor → sin duplicados.
 */
export function collectBlockTexts(root: any): string[] {
  const out: string[] = [];
  // <br> se marca con U+2028 (no con \n) para distinguir un salto REAL de los
  // saltos de formato del código fuente, que caen a media oración.
  const BR = '\u2028';
  const LONG_BLOCK = 1200; // chars: un bloque más largo con <br> se parte por ellos
  const pushOne = (t: string) => {
    const v = t.replace(/\u2028/g, '\n').trim();
    if (v.length > 2) out.push(v);
  };
  const push = (t: string | null | undefined, lineBreaksAreParagraphs: false | 'loose' | 'pre' = false) => {
    const v = t ?? '';
    // Un bloque (o texto suelto) largo hecho de líneas con <br> — texto
    // corrido maquetado con <br>, no un verso — sería un párrafo de cientos de
    // chunks: cada línea es un párrafo. Los cortos (poemas, direcciones) se
    // quedan juntos con \n. Para texto SUELTO (fuera de todo bloque) y <pre>,
    // los saltos del código fuente también separan párrafos — es lo que hacía
    // el respaldo por \n del extractor viejo; en un <p> NO (caen a media oración).
    let w = v;
    if (lineBreaksAreParagraphs === 'loose' && !v.includes(BR) && v.length > LONG_BLOCK) {
      // Texto suelto: un salto de línea es frontera de párrafo solo si hay
      // línea en blanco o la línea anterior cierra oración. Si no, es el ancho
      // de columna del código fuente y se une con espacio (no partir oraciones).
      w = v
        .split(/\n\s*\n/)
        .map((block) => block.replace(/([.!?:;…»"”)\]])[ \t]*\n\s*/g, `$1${BR}`).replace(/\s*\n\s*/g, ' '))
        .join(BR);
    }
    const sep = w.includes(BR) ? /\u2028+/ : lineBreaksAreParagraphs === 'pre' && w.includes('\n') ? /\n+/ : null;
    if (w.length > LONG_BLOCK && sep) {
      // Líneas muy cortas ("No", "Sí", "II") se pegan a la vecina en vez de
      // perderse por el filtro de > 2 chars de pushOne.
      const merged: string[] = [];
      let carry = '';
      for (const raw of w.split(sep)) {
        const line = raw.trim();
        if (!line) continue;
        if (line.replace(/\s+/g, '').length <= 2) {
          if (merged.length) merged[merged.length - 1] += ` ${line}`;
          else carry = carry ? `${carry} ${line}` : line;
          continue;
        }
        merged.push(carry ? `${carry} ${line}` : line);
        carry = '';
      }
      if (carry) merged.push(carry);
      for (const line of merged) pushOne(line);
    } else {
      pushOne(w);
    }
  };
  const hasBlockInside = (el: any): boolean =>
    typeof el?.querySelector === 'function' && el.querySelector(BLOCK_SELECTOR) != null;
  // Texto de un nodo con <br> como salto de línea (textContent los pierde y
  // pega "línea1línea2": una sola "palabra" para TTS y karaoke).
  const textWithBreaks = (node: any): string => {
    if (node.nodeType === 3) return node.textContent ?? '';
    if (node.nodeType !== 1) return '';
    const tag = String(node.localName || node.nodeName || '').toLowerCase();
    if (tag === 'br') return BR;
    let out = '';
    for (const child of Array.from<any>(node.childNodes ?? [])) out += textWithBreaks(child);
    return out;
  };

  const walk = (el: any): void => {
    let run = '';
    const flush = () => {
      push(run, 'loose'); // texto suelto: sus saltos de línea pueden separar párrafos
      run = '';
    };
    const children: any[] = Array.from(el?.childNodes ?? []);
    for (const node of children) {
      if (node.nodeType === 3) {
        run += node.textContent ?? '';
        continue;
      }
      if (node.nodeType !== 1) continue;
      const tag = String(node.localName || node.nodeName || '').toLowerCase();
      if (tag === 'br') {
        // Texto suelto partido con <br> (capítulos sin <p>): cada línea es un
        // párrafo, como hacía el respaldo por saltos — si no, todo el capítulo
        // quedaba en UN párrafo gigante junto a su único encabezado. Una línea
        // muy corta ("No", "II") no se corta sola: sigue con la siguiente.
        if (run.replace(/\s+/g, '').length > 2) flush();
        else if (run.trim()) run += ' ';
        continue;
      }
      if (hasBlockInside(node)) {
        // Contenedor (de bloque o inline que envuelve bloques): descender.
        flush();
        walk(node);
      } else if (BLOCK_SET.has(tag)) {
        flush();
        // <pre>: cada línea cuenta. <p>, títulos, ítems: un solo párrafo. Un
        // <div>/<section>… hoja con texto plano largo se parte como texto
        // suelto (línea en blanco o fin de oración), igual que el respaldo
        // por \n del extractor viejo cuando era el único bloque.
        const mode = tag === 'pre' ? 'pre' : PARAGRAPH_TAGS.has(tag) ? false : 'loose';
        push(textWithBreaks(node), mode);
      } else {
        run += textWithBreaks(node); // inline (span, em, a…) dentro del texto
      }
    }
    flush();
  };

  walk(root);
  return out;
}

/**
 * Elimina nodos que no son contenido legible (CSS, JS, metadatos) para que
 * textContent y los selectores de párrafo no capturen reglas de estilo —
 * p.ej. "@page {padding: 0pt...}" aparecía como párrafo en portadas.
 * Acepta Document o elemento suelto (ambos soportan querySelectorAll).
 */
function stripNonContent(root: any): void {
  if (typeof root?.querySelectorAll !== 'function') return;
  try {
    root.querySelectorAll('style, script, head, link, meta, title').forEach((el: any) => el.remove?.());
  } catch {
    // Si el DOM parcial no soporta remove(), se deja tal cual.
  }
}

/**
 * Extrae la portada del ePub como dataURL JPEG reducido (~200px de ancho).
 * Intenta book.coverUrl() primero (blob URL de epubjs); si falla, busca en
 * el manifest el item con properties 'cover-image'. Libera el blob URL
 * generado en cualquier caso.
 */
async function extractCoverDataUrl(book: any): Promise<string | undefined> {
  let blobUrl: string | undefined;

  try {
    blobUrl = await book.coverUrl();

    if (!blobUrl) {
      // Fallback: busca en el manifest el item marcado como cover-image
      const manifest = book.packaging?.manifest;
      const coverItem = manifest
        ? Object.values(manifest).find((it: any) => it?.properties?.includes?.('cover-image'))
        : undefined;
      if (coverItem && typeof (coverItem as any).href === 'string') {
        const blob: Blob = await book.archive.getBlob((coverItem as any).href);
        blobUrl = URL.createObjectURL(blob);
      }
    }

    if (!blobUrl) return undefined;

    return await new Promise<string | undefined>((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const scale = 200 / img.width;
          const canvas = document.createElement('canvas');
          canvas.width = 200;
          canvas.height = Math.round(img.height * scale) || 1;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(undefined);
            return;
          }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        } catch {
          resolve(undefined);
        }
      };
      img.onerror = () => resolve(undefined);
      img.src = blobUrl as string;
    });
  } catch {
    return undefined;
  } finally {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  }
}
