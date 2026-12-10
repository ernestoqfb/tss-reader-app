export interface ExtractedDoc {
  title: string;
  author?: string;
  chapters: Chapter[];
  sourceType: 'pdf' | 'epub';
  language?: string;
  totalPages?: number;
  totalCharacters: number;
  estimatedDurationMs?: number;
  coverImage?: ArrayBuffer;
  /** Portada del ePub como dataURL JPEG reducido (~200px de ancho). undefined para PDF. */
  coverDataUrl?: string;
  metadata?: Record<string, string>;
  /** Versión del extractor ePub. Ausente = extractor viejo (podía duplicar el
   *  texto en párrafos contenedor; ver lib/doc-normalize). 2 = bloques hoja. */
  extractorVersion?: number;
}

export interface Chapter {
  id: string;
  title: string;
  paragraphs: Paragraph[];
  index: number;
  totalCharacters: number;
  estimatedDurationMs?: number;
}

export interface Paragraph {
  id: string;
  text: string;
  chapterId: string;
  page?: number;
}

export interface TokenPosition {
  wordIndex: number;
  charStart: number;
  charEnd: number;
}
