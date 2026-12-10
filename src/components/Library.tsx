import { useState, useCallback, useMemo } from 'react';
import { useLibrary } from '../hooks/useLibrary';
import { useLibraryStore } from '../store/library-store';
import type { LibraryEntry } from '../store/library-store';
import { hasCleanLayout } from '../store/library-store';
import { useDocumentStore } from '../store/document-store';
import { usePlaybackStore } from '../store/playback-store';
import { loadDoc, deleteDoc } from '../lib/library-docs';
import { normalizeDoc } from '../lib/doc-normalize';
import { useAnnotationsStore } from '../store/annotations-store';
import { SyncPanel } from './SyncPanel';
import { ImportDropzone } from './ImportDropzone';
import '../styles/library.css';

/** Duración estimada en segundos a partir de caracteres (heurística: ~15 caracteres/segundo hablado). */
function estimateSeconds(totalCharacters: number): number {
  return totalCharacters / 15;
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function progressInfo(book: LibraryEntry): { pct: number; label: string } {
  if (book.lastReadChapter == null) {
    return { pct: 2, label: 'Nuevo' };
  }
  // % real por caracteres (lo persiste ReaderView); barra con mínimo visible 2%.
  const pct = Math.max(2, Math.min(100, book.lastReadPercent ?? 2));
  return { pct, label: `${book.lastReadPercent ?? 0}% · Cap. ${book.lastReadChapter + 1}` };
}

export function Library() {
  const { books, removeBook } = useLibrary();
  const [openError, setOpenError] = useState<string | null>(null);

  const totalSeconds = useMemo(
    () => books.reduce((sum, b) => sum + estimateSeconds(b.totalCharacters), 0),
    [books],
  );

  const handleOpen = useCallback(async (id: string) => {
    setOpenError(null);
    try {
      const rawDoc = await loadDoc(id);
      if (!rawDoc) {
        setOpenError('No se encontró el contenido guardado de este libro. Vuelve a importar el archivo.');
        return;
      }
      // Limpia EN MEMORIA los párrafos contenedor duplicados de ePubs del
      // extractor viejo (ver doc-normalize) y reubica posición/anotaciones al
      // documento limpio. El doc guardado (IDB y nube) NO se reescribe: así
      // siempre está el original para reubicar índices viejos que lleguen por
      // sync, y nada de lo que la heurística quite se pierde para siempre.
      const norm = normalizeDoc(rawDoc);
      const doc = norm.doc;
      if (norm.changed) {
        const entry = useLibraryStore.getState().books.find((b) => b.id === id);
        if (entry && !hasCleanLayout(entry)) {
          // Índices en el espacio viejo → reubicar UNA vez y marcar (la marca
          // viaja en el sync junto con los índices). Sin posición: solo marcar,
          // para que el avance que se guarde de aquí en adelante (ya en el
          // espacio limpio) no se reubique en otro dispositivo.
          const pos =
            entry.lastReadChapter != null && entry.lastReadParagraph != null
              ? {
                  chapter: entry.lastReadChapter,
                  ...norm.remapPosition(entry.lastReadChapter, entry.lastReadParagraph, entry.lastReadChunk ?? 0),
                }
              : undefined;
          useLibraryStore.getState().setMigratedPosition(id, pos);
        }
        // Anotaciones (locales): idempotente por extracto — si el párrafo en su
        // índice del doc LIMPIO ya coincide, ya estaba reubicada.
        const starts = (text: string | undefined, excerpt: string) =>
          !!text && text.trim().startsWith(excerpt.replace(/…$/, ''));
        useAnnotationsStore.getState().remapBook(id, (a) => {
          const clean = doc.chapters[a.chapterIndex]?.paragraphs[a.paragraphIndex]?.text;
          if (starts(clean, a.excerpt)) return null;
          const old = rawDoc.chapters[a.chapterIndex]?.paragraphs[a.paragraphIndex]?.text;
          if (!starts(old, a.excerpt)) return null;
          return norm.newParagraphIndex(a.chapterIndex, a.paragraphIndex);
        });
      }
      useDocumentStore.setState({ doc, isLoading: false, error: null, currentBookId: id });
      const book = useLibraryStore.getState().books.find((b) => b.id === id);
      if (book && book.lastReadChapter != null && book.lastReadParagraph != null) {
        // B2: clampa los índices restaurados contra el doc REAL antes de aplicarlos.
        // Un libro re-extraído (parser nuevo, menos capítulos/párrafos) puede tener
        // guardado un índice fuera de rango → hacer seek ahí rompería la lectura.
        const ci = Math.max(0, Math.min(book.lastReadChapter, doc.chapters.length - 1));
        const chapter = doc.chapters[ci];
        const pi = chapter
          ? Math.max(0, Math.min(book.lastReadParagraph, chapter.paragraphs.length - 1))
          : 0;
        usePlaybackStore.getState().seekToParagraph(ci, pi);
      } else {
        // Libro sin posición guardada (nuevo o bajado por sync sin leer): al
        // inicio. Sin esto heredaba el capítulo/párrafo del ÚLTIMO libro
        // abierto (el playback-store no se resetea al cerrar) y el efecto de
        // progreso lo guardaba como su posición.
        usePlaybackStore.getState().seekToParagraph(0, 0);
      }
    } catch (err) {
      console.error('Error al abrir el libro', err);
      setOpenError('Error al abrir el libro guardado.');
    }
  }, []);

  const handleRemove = useCallback((id: string) => {
    removeBook(id);
    deleteDoc(id).catch((err) => console.error('Error al borrar el documento persistido', err));
  }, [removeBook]);

  return (
    <div className="lib-view">
      <div className="lib-head">
        <div className="lib-head__titles">
          <span className="lib-kicker">Continúa escuchando</span>
          <h1 className="lib-title">Tu biblioteca</h1>
        </div>
        <span className="lib-stats">
          {books.length} libro{books.length === 1 ? '' : 's'} · {formatDuration(totalSeconds)} escuchadas
        </span>
      </div>

      <ImportDropzone />

      <SyncPanel />

      {openError && <p className="lib-dropzone__error">{openError}</p>}

      {books.length === 0 ? (
        <p className="lib-empty">Sin libros en la biblioteca</p>
      ) : (
        <div className="lib-list">
          {books.map((book) => {
            const { pct, label } = progressInfo(book);
            const meta = [book.author, book.sourceType.toUpperCase(), formatDuration(estimateSeconds(book.totalCharacters))]
              .filter(Boolean)
              .join(' · ');
            return (
              <div
                key={book.id}
                className="lib-card"
                role="button"
                tabIndex={0}
                onClick={() => handleOpen(book.id)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleOpen(book.id); } }}
              >
                <div className="lib-card__cover">
                  {book.coverDataUrl ? (
                    <img src={book.coverDataUrl} alt="" />
                  ) : (
                    <div className="lib-card__cover-fallback">
                      {book.title.trim().charAt(0).toUpperCase() || '?'}
                    </div>
                  )}
                </div>
                <div className="lib-card__body">
                  <h3 className="lib-card__title">{book.title}</h3>
                  <span className="lib-card__meta">{meta}</span>
                </div>
                <div className="lib-card__progress">
                  <div className="lib-card__progress-row">
                    <span className="lib-card__progress-label">{label}</span>
                    <span className="lib-card__continue">Continuar ›</span>
                  </div>
                  <div className="lib-card__bar">
                    <div className="lib-card__bar-fill" style={{ width: `${pct}%` }} />
                  </div>
                </div>
                <button
                  onClick={(e) => { e.stopPropagation(); handleRemove(book.id); }}
                  className="lib-card__remove"
                  aria-label="Eliminar de la biblioteca"
                >
                  ✕
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

