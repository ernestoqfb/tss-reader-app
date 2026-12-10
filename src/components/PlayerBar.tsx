import { diag } from '../lib/diag';
import { useEffect, useMemo, useRef, useState } from 'react';
import { usePlayback } from '../hooks/usePlayback';
import { usePlaybackStore } from '../store/playback-store';
import { useDocumentStore } from '../store/document-store';
import { useLibraryStore } from '../store/library-store';
import { playerAgent } from '../agents/player';
import { fetchTTS } from '../agents/tts-client';
import { chunkParagraph } from '../agents/chunker';
import { VoiceSelector } from './VoiceSelector';
import { IconPlay, IconSpinner } from './icons';
import { SpeedControl } from './SpeedControl';
import { prefetchNext } from '../lib/prefetch';
import { setupMediaSession, clearMediaSession, updatePositionState } from '../lib/media-session';
import type { ExtractedDoc, Paragraph, TTSChunk } from '../types';
import '../styles/player.css';

// Alturas de las 10 barras decorativas del waveform (spec §Player flotante).
const WAVE_BARS = [14, 22, 10, 26, 18, 28, 12, 24, 16, 20];

// ── Pre-calentado (warm) con concurrencia GLOBAL ────────────────────────
// Cola + contador a nivel de MÓDULO (sobreviven re-renders y son únicos en
// toda la app): como máximo WARM_CONCURRENCY fetches de warm simultáneos en
// total, no por invocación de warmRemaining. Antes cada llamada lanzaba su
// propio pool de 3 workers, así que dos pools solapados (arranque de párrafo
// + queueUpcoming + cruce de párrafo) llegaban a 6-9 POSTs concurrentes que
// competían por la red contra el fetch CRÍTICO del siguiente chunk — y en la
// frontera de chunk ese retraso dejaba un hueco de silencio donde iOS
// suspende el JS y mata la reproducción en background. Con el dedupe
// in-flight de fetchTTS (M16), un chunk ya en vuelo se comparte sin doble POST.
const WARM_CONCURRENCY = 3;
let warmInflight = 0;
const warmQueue: Array<() => Promise<void>> = [];

/** Arranca jobs de la cola mientras haya slots libres. Se llama al encolar y
 *  al liberarse un slot (así la cola siempre drena). */
function pumpWarm(): void {
  while (warmInflight < WARM_CONCURRENCY && warmQueue.length > 0) {
    const job = warmQueue.shift()!;
    warmInflight += 1;
    void job().finally(() => {
      warmInflight -= 1;
      pumpWarm();
    });
  }
}

function scheduleWarmJob(job: () => Promise<void>): void {
  warmQueue.push(job);
  pumpWarm();
}

interface PlayerBarProps {
  doc: ExtractedDoc;
}

export function PlayerBar({ doc }: PlayerBarProps) {
  const {
    // voiceId/speed/paragraphIndex ya NO se leen del render: los handlers de
    // navegación y de Media Session los toman de usePlaybackStore.getState() al
    // momento del evento (M2/M3), evitando closures stale. generationId sí se
    // mantiene por render: alimenta el efecto que resetea el contador de saltos
    // (B1). chapterIndex se mantiene por la metadata de Media Session y el JSX.
    isPlaying, isBuffering, volume,
    chapterIndex, generationId,
    nextParagraph, prevParagraph, nextChapter, prevChapter,
    setVolume, setBuffering, setParagraphTiming,
  } = usePlayback();

  // En dispositivos táctiles (iOS/Android) el volumen lo mandan los botones
  // físicos del sistema: no mostramos slider y la ganancia interna queda en 1
  // (en iOS audio.volume es no-op, pero en Android un valor persistido <1
  // atenuaría sin forma de subirlo).
  const isTouchDevice = useMemo(() => window.matchMedia('(pointer: coarse)').matches, []);

  // ── Auto-hide del player (modo limpio, fullscreen en landscape) ──────────
  // Mientras está reproduciendo y el usuario no interactúa, el player se oculta
  // tras ~3s para maximizar el área de lectura. Cualquier interacción (tap/press
  // o control) lo reaparece y reinicia el contador. En pausa permanece siempre
  // visible (no tiene sentido ocultar los controles si no está reproduciendo).
  const [controlsHidden, setControlsHidden] = useState(false);
  // Aviso visible cuando el navegador RECHAZA el play (iOS sin gesto válido).
  // Antes esto era mudo: la UI volvía a pausa y el usuario solo veía ▶ sin
  // sonido, sin forma de saber qué pasaba.
  const [playBlocked, setPlayBlocked] = useState(false);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const kickHideTimer = () => {
    setControlsHidden(false);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    if (usePlaybackStore.getState().isPlaying) {
      hideTimerRef.current = setTimeout(() => setControlsHidden(true), 3000);
    }
  };

  useEffect(() => {
    const playing = usePlaybackStore.getState().isPlaying;
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    // Al reproducir, armamos el contador; al pausar, lo mostramos y cancelamos.
    if (playing) {
      setControlsHidden(false);
      hideTimerRef.current = setTimeout(() => setControlsHidden(true), 3000);
    } else {
      setControlsHidden(false);
    }
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, [isPlaying]);

  useEffect(() => () => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
  }, []);

  // Al cerrar el lector se descarta el estado oculto para la próxima apertura.
  useEffect(() => () => setControlsHidden(false), []);

  // Cuando el player está OCULTO, un tap/pointerdown en cualquier parte de la
  // pantalla lo reaparece (el player trasladado fuera está con pointer-events
  // none, así que el tap cae en el cuerpo del lector — lo capturamos aquí).
  useEffect(() => {
    if (!controlsHidden) return;
    const reShow = () => kickHideTimer();
    document.addEventListener('pointerdown', reShow, { passive: true });
    document.addEventListener('touchstart', reShow, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', reShow);
      document.removeEventListener('touchstart', reShow);
    };
  }, [controlsHidden]);

  // Aplica el volumen persistido/actual al GainNode del agente. Corre en montaje
  // (restaura la preferencia guardada por zustand persist) y en cada cambio.
  useEffect(() => {
    playerAgent.setVolume(isTouchDevice ? 1 : volume);
  }, [volume, isTouchDevice]);

  // Un párrafo con TTS irrecuperable (texto raro, respuesta 4xx) NO debe
  // congelar el libro: se marca en error y se salta al siguiente, con tope de
  // saltos consecutivos para no ciclar en un capítulo enteramente malo.
  const consecutiveSkipsRef = useRef(0);
  const MAX_CONSECUTIVE_SKIPS = 3;

  // B1: cualquier cambio de generación arranca un tramo nuevo → se reinicia el
  // contador de saltos consecutivos. Cubre el cambio de voz/velocidad (bumpea
  // generación desde el store, fuera de estos handlers) y el seek; la
  // navegación de usuario además lo resetea síncronamente en su handler. Sin
  // esto, tras 3 saltos previos cada ▶ sobre un tramo malo pausaba en seco.
  useEffect(() => {
    consecutiveSkipsRef.current = 0;
  }, [generationId]);

  const skipToNextAfterError = (gen: number) => {
    if (usePlaybackStore.getState().generationId !== gen) return;
    if (consecutiveSkipsRef.current >= MAX_CONSECUTIVE_SKIPS) {
      usePlaybackStore.getState().pause();
      return;
    }
    consecutiveSkipsRef.current += 1;
    const store = usePlaybackStore.getState();
    const before = `${store.chapterIndex}-${store.paragraphIndex}`;
    store.nextParagraph(doc);
    const after = usePlaybackStore.getState();
    if (`${after.chapterIndex}-${after.paragraphIndex}` === before) {
      usePlaybackStore.getState().pause(); // fin del documento
      return;
    }
    const chapter = doc.chapters[after.chapterIndex];
    const paragraph = chapter?.paragraphs[after.paragraphIndex];
    // M2: voz/velocidad del STORE (`after`), no del closure de render.
    // skipToNextAfterError se invoca desde los callbacks registrados en el efecto
    // [doc], que capturan los valores de render del PRIMER montaje; usar
    // voiceId/speed de render haría que el libro siguiera indefinidamente con la
    // voz/velocidad viejas bajo una generación válida (nada lo corregiría jamás).
    if (paragraph) void loadAndPlayParagraph(paragraph, after.voiceId, after.speed, after.generationId);
  };

  // ── Reproducción PROGRESIVA por chunk (≈1-2 oraciones) ──────────────────
  // Antes se descargaban TODOS los chunks del párrafo antes de sonar — en
  // párrafos grandes el arranque tardaba varios segundos. Ahora la unidad de
  // reproducción es el chunk: suena el primero de inmediato y los siguientes
  // se descargan en background y se encadenan al terminar cada uno (el
  // endCallback distingue "siguiente chunk" de "siguiente párrafo").
  interface ChunkChain {
    gen: number;
    paragraph: Paragraph;
    chunks: TTSChunk[];
    nextIndex: number;
    wordOffset: number; // palabras acumuladas de chunks ya reproducidos
    // A3: token por-invocación de queueUpcoming. Los guards gen/identidad no
    // distinguen DOS queueUpcoming vivos sobre la misma chain (p.ej. el
    // re-fetch del endCallback carreando contra un pre-encolado en vuelo).
    // playChunkFromChain lo incrementa en cada reproducción MANUAL (camino que
    // NO es el pre-encolado); queueUpcoming captura el valor al arrancar y
    // aborta si cambió antes de encolar.
    queueEpoch: number;
    // Contador de chunks pre-calentados por warmRemaining (solo diagnóstico).
    warmCount: number;
    // Prefijo de palabras por chunk (memo perezoso de chunkWordStart).
    wordStarts?: number[];
  }
  const chainRef = useRef<ChunkChain | null>(null);

  /** Palabras del párrafo ANTES del chunk `idx`: prefijo fijo calculado del
   *  texto de los chunks. El karaoke lo usa en lugar del acumulador mutable
   *  `wordOffset`: dos contadores que avanzan por separado (nextIndex y
   *  wordOffset) bastaba que divergieran UNA vez en un párrafo de cientos de
   *  chunks para que el índice global saliera del párrafo y el resaltado
   *  desapareciera el resto del párrafo (campo, dic-2026, Deep Work cap. 8). */
  const chunkWordStart = (chain: ChunkChain, idx: number): number => {
    if (!chain.wordStarts) {
      const starts = [0];
      for (const c of chain.chunks) starts.push(starts[starts.length - 1] + c.text.split(/\s+/).filter(Boolean).length);
      chain.wordStarts = starts;
    }
    const i = Math.max(0, Math.min(idx, chain.wordStarts.length - 1));
    return chain.wordStarts[i];
  };
  // Último reintento de play() en background (playBlocked con pantalla
  // apagada): máximo uno por ventana de 10s para no ciclar contra un rechazo
  // persistente.
  const bgRetryAtRef = useRef(0);

  const fetchChunkWithRetry = async (chunk: TTSChunk, gen: number) => {
    // Errores transitorios (red intermitente, 429) se reintentan solos con
    // backoff antes de rendirse.
    let ttsResult = await fetchTTS(chunk);
    for (let attempt = 1; !ttsResult.success && ttsResult.error.recoverable && attempt <= 3; attempt++) {
      await new Promise((r) => setTimeout(r, ((!ttsResult.success && ttsResult.error.retryAfterMs) || 1500) * attempt));
      if (usePlaybackStore.getState().generationId !== gen) return ttsResult;
      ttsResult = await fetchTTS(chunk);
    }
    return ttsResult;
  };

  /** Persiste el chunk sonando DIRECTO a la biblioteca (sin pasar por el
   *  render de ReaderView, que en background puede diferirse): así la posición
   *  intra-párrafo sobrevive un kill de la PWA aunque React no re-renderice. */
  const persistChunkProgress = (chunkIdx: number) => {
    const bookId = useDocumentStore.getState().currentBookId;
    if (!bookId) return;
    const st = usePlaybackStore.getState();
    useLibraryStore.getState().updateProgress(bookId, st.chapterIndex, st.paragraphIndex, undefined, chunkIdx);
  };

  /** Reproduce el chunk chainRef.nextIndex y avanza el estado de la cadena. */
  const playChunkFromChain = async (): Promise<void> => {
    const chain = chainRef.current;
    if (!chain) return;
    // En los returns por generación obsoleta hay que LIMPIAR el buffering: si
    // queda en true, el botón ▶ se deshabilita (⏳) para siempre y la app se
    // "muere" tras un cambio de voz/velocidad a media carga. El dueño de la
    // generación nueva lo vuelve a poner en true cuando carga lo suyo.
    if (usePlaybackStore.getState().generationId !== chain.gen) {
      setBuffering(false);
      return;
    }
    const chunk = chain.chunks[chain.nextIndex];
    if (!chunk) return;

    // C1: cuenta este fetch como "en vuelo" (mismo contrato A5 que
    // queueUpcoming): sin él, el watchdog de regreso a foreground no veía este
    // camino (endCallback → playChunkFromChain) y podía lanzar una RECARGA que
    // competía con este fetch — al resolver, el load()+play() de abajo pisaba
    // lo que la cadena nueva ya estaba sonando (audio duplicado/saltado).
    markExpecting(1);
    let ttsResult: Awaited<ReturnType<typeof fetchChunkWithRetry>>;
    try {
      ttsResult = await fetchChunkWithRetry(chunk, chain.gen);
    } finally {
      markExpecting(-1);
    }
    // C2: gate de IDENTIDAD de chain además del de generación. El watchdog (o
    // cualquier recarga) pudo reemplazar chainRef por una chain NUEVA con la
    // MISMA generación mientras este fetch estaba en vuelo (iOS congela el JS
    // en el hueco de silencio y la gen no cambia): sin este guard, este load()
    // pisaría la reproducción de la cadena nueva.
    if (usePlaybackStore.getState().generationId !== chain.gen || chainRef.current !== chain) {
      setBuffering(false);
      return;
    }

    if (!ttsResult.success) {
      setParagraphTiming(chain.paragraph.id, { status: 'error', error: ttsResult.error });
      setBuffering(false);
      // empty_audio es "recuperable" solo para efectos de reintento inmediato
      // (bytes frescos, no cachear). Si tras los reintentos SIGUE vacío, el
      // texto no produce audio (separadores exóticos que el filtro del chunker
      // no atrapó): pausar aquí plantaba el libro para siempre — se salta.
      if (ttsResult.error.recoverable && ttsResult.error.code !== 'empty_audio') {
        usePlaybackStore.getState().pause();
      } else {
        skipToNextAfterError(chain.gen);
      }
      return;
    }

    consecutiveSkipsRef.current = 0;
    chain.nextIndex += 1;
    // Posición intra-párrafo: sonando el chunk nextIndex-1 de la cadena.
    usePlaybackStore.getState().setChunkPos(chain.nextIndex - 1, chain.chunks.length);
    persistChunkProgress(chain.nextIndex - 1);
    // A3: reproducción MANUAL de un chunk (distinta del swap pre-encolado) →
    // avanza el epoch. Un queueUpcoming lanzado antes de este punto capturó un
    // epoch menor y abortará en su gate post-await, sin encolar un chunk ya
    // superado (evita el duplicado/saltado con karaoke corrido).
    chain.queueEpoch += 1;
    playerAgent.load(chain.paragraph.id, [ttsResult.data.audio], ttsResult.data.words, ttsResult.data.durationMs);
    setParagraphTiming(chain.paragraph.id, { status: 'ready', timings: ttsResult.data.words });
    playerAgent.play();
    usePlaybackStore.getState().play();
    setBuffering(false);
    // Position state → mejor promoción de la notificación de medios en Android
    // (la notificación exenta a la app del congelamiento de background).
    updatePositionState(ttsResult.data.durationMs, 0);

    // Pre-ENCOLADO del siguiente chunk en el player (no solo warm-up del
    // cache): el swap+play en `ended` es síncrono, requisito de Android para
    // que el audio siga en background (un play() tras fetch async se bloquea).
    void queueUpcoming(chain);
  };

  /** Posición del párrafo siguiente sin mutar el store (para pre-encolar). */
  const nextPosition = (c: number, p: number): { chapter: number; paragraph: number } | null => {
    const ch = doc.chapters[c];
    if (ch && p + 1 < ch.paragraphs.length) return { chapter: c, paragraph: p + 1 };
    if (c + 1 < doc.chapters.length && (doc.chapters[c + 1]?.paragraphs.length ?? 0) > 0) {
      return { chapter: c + 1, paragraph: 0 };
    }
    return null;
  };

  // Cadena pre-armada del párrafo siguiente; se activa en el chunkStart con
  // paragraphAdvance (el player ya está sonando su primer chunk).
  const pendingNextChainRef = useRef<ChunkChain | null>(null);

  // A5: contador de fetches de pre-encolado EN VUELO. Puede haber varios
  // solapados (el re-fetch del endCallback carreando contra un pre-encolado),
  // así que se usa un contador y no un booleano: el motor MSE debe seguir
  // "esperando más" mientras CUALQUIER fetch siga vivo. Al motor le llega
  // `count > 0`; el clásico lo ignora (no-op). El try/finally garantiza el
  // decremento aun si el fetch aborta por generación/epoch obsoletos.
  const expectingMoreRef = useRef(0);
  const markExpecting = (delta: number) => {
    expectingMoreRef.current = Math.max(0, expectingMoreRef.current + delta);
    playerAgent.setExpectingMore(expectingMoreRef.current > 0);
  };

  // ── Pre-calentar al cache los chunks restantes del párrafo ──────────────
  // Cuando un párrafo empieza a sonar (o al encolar un chunk), descargar y
  // cachear los chunks restantes con ANTELACIÓN, para que cada `queueUpcoming`
  // posterior encuentre el chunk en cache (hit instantáneo) en vez de esperar
  // latencia de red + síntesis — crítico a 2x donde el margen se reduce.
  // Fire-and-forget: el resultado real lo consume queueUpcoming/playChunk;
  // aquí solo llenamos el cache. La generación gatea el trabajo obsoleto.
  //
  // Auditoría GPT-5.6 Luna (hallazgos corregidos):
  //  • ALTO: NO disparar TODOS los chunks en paralelo (ráfaga 429). Se limita
  //    la concurrencia a WARM_CONCURRENCY POSTs simultáneos — ahora con límite
  //    GLOBAL en cola module-level (scheduleWarmJob), no 3 por invocación:
  //    pools solapados (arranque + queueUpcoming + cruce) competían por la red
  //    contra el fetch crítico del siguiente chunk, y el hueco resultante en
  //    la frontera de chunk mataba la reproducción en background de iOS.
  //  • MEDIO: NO escribir setParagraphTiming aquí — timingsByParagraph tiene
  //    un solo slot por párrafo y una finalización fuera de orden sobrescribiría
  //    los timings del chunk EN reproducción. El estado 'ready' lo escribe solo
  //    el chunk realmente cargado (playChunkFromChain/chunkStartCallback).
  //  • BAJO: warmCount solo cuenta éxitos (los fallos/429 no inflan el diag).
  const warmRemaining = (chain: ChunkChain, fromIndex: number): void => {
    for (let i = fromIndex; i < chain.chunks.length; i++) {
      const chunk = chain.chunks[i];
      scheduleWarmJob(async () => {
        // Gate pre-fetch: si la generación quedó obsoleta mientras el job
        // esperaba en la cola, no gastar red en trabajo muerto. (No se gatea
        // por chainRef: en el cruce de párrafo la chain aún vive en
        // pendingNextChainRef hasta que el chunkStart la activa.)
        if (usePlaybackStore.getState().generationId !== chain.gen) return;
        try {
          const r = await fetchTTS(chunk);
          if (
            r.success &&
            usePlaybackStore.getState().generationId === chain.gen &&
            chainRef.current === chain
          ) {
            chain.warmCount = (chain.warmCount || 0) + 1;
          }
        } catch {
          // Err del warm es best-effort; el path real reintenta con backoff.
        }
      });
    }
  };

  const queueUpcoming = async (chain: ChunkChain): Promise<void> => {
    // A3: epoch de la cadena al arrancar. Si otro camino MANUAL
    // (playChunkFromChain vía endCallback) avanza la cadena mientras este fetch
    // está en vuelo, el epoch cambia y este queueUpcoming aborta sin encolar.
    const epoch = chain.queueEpoch;
    pendingNextChainRef.current = null;
    // A5: desde aquí y hasta que TODOS los fetches de esta invocación aterricen
    // hay "más por venir" → un underrun no debe leerse como fin de stream.
    markExpecting(1);
    try {
      const upcoming = chain.chunks[chain.nextIndex];
      if (upcoming) {
        // Una sola falla aquí dejaba la frontera SIN queuedUrl y la cadena
        // moría en background sin reintento — mismo retry/backoff del camino
        // crítico (los gates gen/chain/epoch de abajo siguen protegiendo).
        const r = await fetchChunkWithRetry(upcoming, chain.gen);
        if (!r.success) diag('queue-fetch-fallo', { idx: chain.nextIndex, err: r.error?.message?.slice(0, 80) });
        if (r.success && usePlaybackStore.getState().generationId === chain.gen && chainRef.current === chain && chain.queueEpoch === epoch) {
          playerAgent.queueNext([r.data.audio], r.data.words, {
            paragraphId: chain.paragraph.id,
            paragraphAdvance: false,
          }, r.data.durationMs);
          // Fix (2): tras encolar el próximo chunk, calentar el resto de la
          // cadena pendiente → los cruces siguientes son cache-hits inmediatos.
          warmRemaining(chain, chain.nextIndex + 1);
        }
        return;
      }
      // Último chunk del párrafo sonando: pre-genera los párrafos siguientes en
      // cache y deja ENCOLADO el primer chunk del párrafo que sigue, con su
      // cadena lista para el auto-avance.
      prefetchNext(doc).catch(() => { /* best-effort */ });
      const store = usePlaybackStore.getState();
      const next = nextPosition(store.chapterIndex, store.paragraphIndex);
      if (!next) return;
      const paragraph = doc.chapters[next.chapter]?.paragraphs[next.paragraph];
      if (!paragraph) return;
      const chunkResult = chunkParagraph({
        paragraphId: paragraph.id,
        paragraphText: paragraph.text,
        voiceId: store.voiceId,
        speed: store.speed,
        maxChunkChars: 250,
        strategy: 'sentence',
      });
      if (!chunkResult.success || chunkResult.data.chunks.length === 0) return;
      const r = await fetchChunkWithRetry(chunkResult.data.chunks[0], chain.gen);
      if (!r.success) {
        diag('queue-fetch-fallo-xparrafo', r.error?.message?.slice(0, 80));
        return;
      }
      if (usePlaybackStore.getState().generationId !== chain.gen || chainRef.current !== chain || chain.queueEpoch !== epoch) return;
      pendingNextChainRef.current = {
        gen: chain.gen,
        paragraph,
        chunks: chunkResult.data.chunks,
        nextIndex: 1,
        wordOffset: 0,
        // Cadena gapless nueva: su propio epoch arranca en 0 y avanza solo cuando
        // ESTA chain reproduzca manualmente (coherente con SU chain, A3).
        queueEpoch: 0,
        warmCount: 0,
      };
      playerAgent.queueNext([r.data.audio], r.data.words, {
        paragraphId: paragraph.id,
        paragraphAdvance: true,
      }, r.data.durationMs);
      // Fix (2)+: en el cruce de párrafo, calentar YA los chunks restantes del
      // párrafo nuevo (el 0 ya quedó encolado arriba). Así el auto-avance
      // arranca con margen de sobra incluso a 2x.
      warmRemaining(pendingNextChainRef.current, 1);
    } finally {
      // A5: el fetch aterrizó (encoló, abortó por gen/epoch, o falló) → un
      // "expecting" menos. Al llegar a 0 el motor vuelve a poder detectar el
      // fin real del stream.
      markExpecting(-1);
    }
  };

  // Load and play current paragraph (arma la cadena de chunks y arranca).
  // startChunk: chunk desde el que continuar (default 0 = párrafo completo).
  // El chunker corta por TEXTO (voz/velocidad solo viajan en la llave de cache),
  // así que los índices de chunk son estables entre generaciones — un cambio de
  // voz/velocidad puede retomar en el MISMO chunk donde iba, sin re-leer al
  // usuario el párrafo desde cero.
  const loadAndPlayParagraph = async (paragraph: Paragraph, voiceId: string, speed: number, gen: number, startChunk = 0) => {
    setBuffering(true);
    setParagraphTiming(paragraph.id, { status: 'fetching' });

    const chunkResult = chunkParagraph({
      paragraphId: paragraph.id,
      paragraphText: paragraph.text,
      voiceId,
      speed,
      maxChunkChars: 250,
      strategy: 'sentence',
    });

    if (!chunkResult.success || chunkResult.data.chunks.length === 0) {
      if (!chunkResult.success) {
        setParagraphTiming(paragraph.id, { status: 'error', error: chunkResult.error });
      }
      setBuffering(false);
      if (chunkResult.success) {
        // Párrafo sin contenido sonoro: pasa al siguiente sin trabarse.
        skipToNextAfterError(gen);
      } else {
        usePlaybackStore.getState().pause();
      }
      return;
    }

    const chunks = chunkResult.data.chunks;
    // Continuación a media cadena: clamp defensivo y acumulado de palabras de
    // los chunks saltados para que el karaoke arranque alineado.
    const start = Math.max(0, Math.min(startChunk, chunks.length - 1));
    const wordOffset = chunks
      .slice(0, start)
      .reduce((n, c) => n + c.text.split(/\s+/).filter(Boolean).length, 0);
    chainRef.current = {
      gen,
      paragraph,
      chunks,
      nextIndex: start,
      wordOffset,
      queueEpoch: 0,
      warmCount: 0,
    };
    // Fix (1): pre-calentar al cache los chunks restantes en cuanto el párrafo
    // arranca, para que los cruces de chunk sean cache-hits (no espera de red).
    // Desde `start` (= nextIndex actual, ya sonando el `start`) hasta el final.
    warmRemaining(chainRef.current, start);
    await playChunkFromChain();
  };

  // Handle play/pause toggle
  const handlePlayPause = async () => {
    // iOS (bug de campo 2026-08: "le doy ▶ y no lee" en iPhone, bien en Android).
    // El play() real ocurre DESPUÉS del fetch TTS, ya fuera del gesto, y Safari
    // lo rechaza salvo que el <audio> haya sido activado DENTRO del gesto. Esto
    // debe ir ANTES de cualquier await de esta función; también fija la sesión
    // de audio como 'playback' para que el switch de silencio no lo enmudezca.
    playerAgent.unlock();
    setPlayBlocked(false);
    // M3: se lee isPlaying del store (no del closure de render) para que el
    // camino desde la Media Session distinga play de pause con el estado vigente,
    // sin depender de que el efecto se haya re-registrado. En el onClick del JSX
    // el valor de render coincide con getState(), así que no cambia nada.
    if (usePlaybackStore.getState().isPlaying) {
      playerAgent.pause();
      usePlaybackStore.getState().pause();
      return;
    }

    // If player already has audio loaded, just resume (not play — sourceNode already started)
    if (playerAgent.getCurrentPositionMs() > 0) {
      const st = usePlaybackStore.getState();
      const chain = chainRef.current;
      // M4: solo se reanuda si el audio cargado pertenece a la generación
      // VIGENTE. Si se cambió voz/velocidad estando en pausa, reanudar sonaría
      // la voz vieja hasta la frontera del chunk → en su lugar se RECARGA el
      // párrafo actual con la voz/velocidad del STORE (no del closure, que
      // puede estar stale). La generación ya es la nueva; no se re-bumpea.
      if (chain && chain.gen === st.generationId) {
        playerAgent.resume();
        st.play();
        return;
      }
      playerAgent.fullStop();
      const chapter = doc.chapters[st.chapterIndex];
      const paragraph = chapter?.paragraphs[st.paragraphIndex];
      if (paragraph) {
        // Continuar en el chunk que estaba sonando al pausar (nextIndex apunta
        // al siguiente por encolar → el actual es nextIndex-1). Solo si la
        // cadena vieja es de ESTE párrafo: un seek por click en pausa también
        // bumpea generación y ahí el offset de chunk no aplica (arranca en 0).
        const startChunk = chain && chain.paragraph.id === paragraph.id
          ? Math.max(0, chain.nextIndex - 1)
          : 0;
        await loadAndPlayParagraph(paragraph, st.voiceId, st.speed, st.generationId, startChunk);
      }
      return;
    }

    // Otherwise, load current paragraph. M3: posición/voz/velocidad/generación se
    // leen del store (no del closure de render) para que el ▶ desde la Media
    // Session tras cambiar la voz en pausa cargue la generación VIGENTE — de otro
    // modo se dispararía loadAndPlayParagraph con una generación ya superada y su
    // guard lo mataría de inmediato (play "muerto" en la pantalla de bloqueo).
    const st = usePlaybackStore.getState();
    const chapter = doc.chapters[st.chapterIndex];
    const paragraph = chapter?.paragraphs[st.paragraphIndex];
    if (paragraph) {
      // Reanudación a MITAD de párrafo: si la biblioteca guardó el chunk donde
      // iba ESTA misma posición (mismo capítulo/párrafo), arrancar desde ahí en
      // vez de re-leer el párrafo completo (párrafos largos = minutos de
      // re-escucha). Los índices de chunk son estables entre voces/velocidades.
      // Prioridad: la cadena viva de ESTA sesión (posición exacta al chunk),
      // luego el lastReadChunk persistido (relanzamiento en frío de la PWA).
      const chain = chainRef.current;
      const bookId = useDocumentStore.getState().currentBookId;
      const entry = bookId
        ? useLibraryStore.getState().books.find((b) => b.id === bookId)
        : undefined;
      const startChunk =
        chain && chain.paragraph.id === paragraph.id && chain.gen === st.generationId
          ? Math.max(0, chain.nextIndex - 1)
          : entry &&
              entry.lastReadChapter === st.chapterIndex &&
              entry.lastReadParagraph === st.paragraphIndex &&
              entry.lastReadChunk != null
            ? entry.lastReadChunk
            : 0;
      await loadAndPlayParagraph(paragraph, st.voiceId, st.speed, st.generationId, startChunk);
    }
  };

  // A1/B1: la navegación INICIADA POR EL USUARIO (⏭/⏮/Cap±, y sus equivalentes
  // de Media Session que comparten estas funciones) invalida toda continuación
  // vieja: bumpGeneration() tras el fullStop() y ANTES de leer generationId para
  // la nueva carga → cualquier fetch/queueUpcoming en vuelo muere en sus guards
  // de generación. Reset del contador de saltos consecutivos: es un tramo nuevo.
  const handleNext = () => {
    playerAgent.fullStop();
    // iOS: el gesto vigente es ESTE toque; el play() llega tras el fetch TTS.
    // Va DESPUÉS del fullStop para que este no aborte el clip de desbloqueo.
    playerAgent.unlock();
    usePlaybackStore.getState().bumpGeneration();
    consecutiveSkipsRef.current = 0;
    nextParagraph(doc);
    // Kick off prefetch immediately for the new position
    prefetchNext(doc).catch(() => {});
    // Auto-play next paragraph. M3: voz/velocidad/generación del store (no del
    // closure de render) para que este handler sea seguro también invocado desde
    // la Media Session, cuyo efecto NO se re-registra al cambiar voz/velocidad. En
    // el onClick del JSX render === getState(), así que no cambia el comportamiento.
    const state = usePlaybackStore.getState();
    const chapter = doc.chapters[state.chapterIndex];
    const paragraph = chapter?.paragraphs[state.paragraphIndex];
    if (paragraph) {
      loadAndPlayParagraph(paragraph, state.voiceId, state.speed, state.generationId);
    }
  };

  const handlePrev = () => {
    playerAgent.fullStop();
    // iOS: el gesto vigente es ESTE toque; el play() llega tras el fetch TTS.
    // Va DESPUÉS del fullStop para que este no aborte el clip de desbloqueo.
    playerAgent.unlock();
    usePlaybackStore.getState().bumpGeneration();
    consecutiveSkipsRef.current = 0;
    prevParagraph(doc);
    // Kick off prefetch immediately for the new position
    prefetchNext(doc).catch(() => {});
    // M3: voz/velocidad/generación del store (ver handleNext) — seguro desde la
    // Media Session.
    const state = usePlaybackStore.getState();
    const chapter = doc.chapters[state.chapterIndex];
    const paragraph = chapter?.paragraphs[state.paragraphIndex];
    if (paragraph) {
      loadAndPlayParagraph(paragraph, state.voiceId, state.speed, state.generationId);
    }
  };

  // Salto de capítulo: mismo patrón que handleNext/handlePrev (fullStop +
  // bump de generación + navegación en el store + auto-play del párrafo 0 del
  // capítulo destino).
  const handleNextChapter = () => {
    playerAgent.fullStop();
    // iOS: el gesto vigente es ESTE toque; el play() llega tras el fetch TTS.
    // Va DESPUÉS del fullStop para que este no aborte el clip de desbloqueo.
    playerAgent.unlock();
    usePlaybackStore.getState().bumpGeneration();
    consecutiveSkipsRef.current = 0;
    nextChapter(doc);
    prefetchNext(doc).catch(() => {});
    const state = usePlaybackStore.getState();
    const chapter = doc.chapters[state.chapterIndex];
    const paragraph = chapter?.paragraphs[state.paragraphIndex];
    // M3: voz/velocidad del store (no del closure de render) — seguro desde la
    // Media Session (seekbackward/seekforward).
    if (paragraph) {
      loadAndPlayParagraph(paragraph, state.voiceId, state.speed, state.generationId);
    }
  };

  const handlePrevChapter = () => {
    playerAgent.fullStop();
    // iOS: el gesto vigente es ESTE toque; el play() llega tras el fetch TTS.
    // Va DESPUÉS del fullStop para que este no aborte el clip de desbloqueo.
    playerAgent.unlock();
    usePlaybackStore.getState().bumpGeneration();
    consecutiveSkipsRef.current = 0;
    prevChapter(doc);
    prefetchNext(doc).catch(() => {});
    const state = usePlaybackStore.getState();
    const chapter = doc.chapters[state.chapterIndex];
    const paragraph = chapter?.paragraphs[state.paragraphIndex];
    // M3: voz/velocidad del store (no del closure de render) — seguro desde la
    // Media Session (seekbackward/seekforward).
    if (paragraph) {
      loadAndPlayParagraph(paragraph, state.voiceId, state.speed, state.generationId);
    }
  };

  // MEDIA SESSION: refleja metadata + estado y enruta los controles del SO
  // (pantalla de bloqueo / centro de control) a los handlers de la app. Se
  // re-registra solo cuando cambia algo que la metadata/playbackState MUESTRAN
  // (doc → título/autor, chapterIndex → capítulo, isPlaying → estado). NO depende
  // de paragraphIndex: los handlers son stateless (leen todo vía getState al
  // momento del evento, M3), así que re-registrarlos en cada avance de párrafo
  // sería ruido. El handler `play` pasa por handlePlayPause, cuyo camino de
  // resume() reanuda el AudioContext suspendido en background.
  useEffect(() => {
    const chapter = doc.chapters[chapterIndex];
    // M3: la pantalla de bloqueo debe comportarse como los botones en pantalla,
    // que se deshabilitan durante el buffering. Navegar en pleno buffering
    // dispararía los dobles-arranques (A1), así que next/prev/capítulo hacen no-op
    // si isBuffering está activo en el store al momento del evento.
    const notBuffering = () => !usePlaybackStore.getState().isBuffering;
    setupMediaSession({
      title: doc.title,
      author: doc.author,
      chapter: chapter?.title,
      playbackState: isPlaying ? 'playing' : 'paused',
      handlers: {
        play: () => {
          if (!usePlaybackStore.getState().isPlaying) handlePlayPause();
        },
        pause: () => {
          if (usePlaybackStore.getState().isPlaying) handlePlayPause();
        },
        next: () => { if (notBuffering()) handleNext(); },
        prev: () => { if (notBuffering()) handlePrev(); },
        nextChapter: () => { if (notBuffering()) handleNextChapter(); },
        prevChapter: () => { if (notBuffering()) handlePrevChapter(); },
      },
    });
  }, [doc, isPlaying, chapterIndex]);

  // Limpia la Media Session al desmontar el PlayerBar.
  useEffect(() => {
    return () => clearMediaSession();
  }, []);

  // ── Watchdog de regreso a foreground (background iOS) ────────────────────
  // En iOS la página vive solo mientras el <audio> suena: si en una frontera
  // de chunk no había pre-encolado listo, el hueco de silencio permite a iOS
  // congelar el JS y la cadena muere con el store en isPlaying=true. Al volver
  // a visible, si el motor está muerto y NO hay fetch en vuelo que la reanude
  // solo (expectingMoreRef), retomamos desde el chunk donde murió — mismo
  // criterio de continuación que el resume de handlePlayPause.
  useEffect(() => {
    if (!doc) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const recover = () => {
      if (document.visibilityState !== 'visible') {
        // Regreso a background con un chequeo pendiente: cancelarlo. Sin esto
        // el timer podía disparar resume()/recarga ya en background y rematar
        // en pausa honesta (auditoría 2026-08-20).
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        return;
      }
      // Delay corto: los callbacks de red que iOS congeló se procesan al
      // despertar; si alguno reanuda solo, este chequeo lo ve y no interviene.
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        // Cinturón además del clear de arriba: si volvimos a hidden por un
        // camino sin visibilitychange, no actuar en background.
        if (document.visibilityState !== 'visible') return;
        const st = usePlaybackStore.getState();
        if (!st.isPlaying || st.isBuffering) return;
        if (playerAgent.isPlayingAudio()) return;
        if (expectingMoreRef.current > 0) return; // fetch vivo: él reanuda
        const chain = chainRef.current;
        if (playerAgent.getCurrentPositionMs() > 0 && chain && chain.gen === st.generationId) {
          playerAgent.resume();
          return;
        }
        // Motor muerto sin posición: la cadena murió en la FRONTERA (el chunk
        // anterior terminó de sonar y su fetch del siguiente quedó congelado),
        // así que `chain.nextIndex` ya apunta al chunk PENDIENTE — retomar
        // exactamente ahí (NO nextIndex-1: ese ya se escuchó completo; el
        // incremento ocurre post-fetch y aquí el fetch nunca aterrizó).
        const chapter = doc.chapters[st.chapterIndex];
        const paragraph = chapter?.paragraphs[st.paragraphIndex];
        if (!paragraph) return;
        const startChunk =
          chain && chain.paragraph.id === paragraph.id && chain.gen === st.generationId
            ? chain.nextIndex
            : 0;
        void loadAndPlayParagraph(paragraph, st.voiceId, st.speed, st.generationId, startChunk);
      }, 600);
    };
    document.addEventListener('visibilitychange', recover);
    window.addEventListener('focus', recover);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', recover);
      window.removeEventListener('focus', recover);
    };
  }, [doc]);

  // Barra espaciadora = play/pause (solo desktop y con libro abierto).
  // Referencia al último handlePlayPause para no re-registrar el listener en
  // cada render (el efecto depende solo de `doc`).
  const playPauseRef = useRef(handlePlayPause);
  playPauseRef.current = handlePlayPause;
  useEffect(() => {
    if (!doc) return; // solo en el lector
    // Solo puntero fino (desktop); en táctil el espacio no debe secuestrarse.
    if (!window.matchMedia('(pointer: fine)').matches) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      // No interferir mientras el foco está en un campo editable.
      const el = document.activeElement as HTMLElement | null;
      if (
        el &&
        (el.isContentEditable ||
          el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          el.tagName === 'SELECT')
      ) {
        return;
      }
      // Evita que el espacio haga scroll en la página.
      e.preventDefault();
      if (!usePlaybackStore.getState().isBuffering) {
        void playPauseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [doc]);

  // Wire karaoke word tracking + auto-advance when audio ends
  useEffect(() => {
    // BUG FIX #1: wordIndex must be pushed to the store so KaraokeText highlights the active word
    playerAgent.setWordChangeCallback((wordIndex) => {
      // El índice llega relativo al CHUNK sonando; el karaoke usa índices
      // globales del párrafo → se suma el offset de chunks ya reproducidos.
      // El chunk SONANDO es nextIndex-1 en todos los caminos (playChunkFromChain
      // incrementa antes de load(); el swap pre-encolado incrementa en el
      // chunkStartCallback antes de los ticks del chunk nuevo).
      const chain = chainRef.current;
      const offset = chain ? chunkWordStart(chain, chain.nextIndex - 1) : 0;
      usePlaybackStore.getState().setWordIndex(offset + wordIndex);
    });

    // Audio corrupto/indecodificable (raro tras validar bytes en fetchTTS, pero
    // posible con un MP3 truncado): el <audio> emite `error` y jamás `ended`, así
    // que sin esto la reproducción moría en silencio. Lo tratamos como chunk
    // fallido y saltamos hacia adelante (con el tope de saltos consecutivos que
    // pausa con gracia si un tramo entero está corrupto).
    // Arranque de un chunk PRE-ENCOLADO (swap síncrono en `ended`): actualiza
    // la contabilidad de la cadena y encola el siguiente. Con paragraphAdvance,
    // activa la cadena pre-armada y mueve el store al párrafo nuevo.
    playerAgent.setChunkStartCallback((meta, timings) => {
      const store = usePlaybackStore.getState();
      const staleChain = meta.paragraphAdvance ? pendingNextChainRef.current : chainRef.current;

      // La generación cambió (voz/velocidad) entre encolar y arrancar: el
      // chunk que acaba de empezar a sonar es HUÉRFANO de la generación vieja.
      // Sin esto, el audio sigue en el párrafo siguiente mientras el store (y
      // el karaoke) se quedan clavados en el recién terminado. Se corta al
      // huérfano y se retoma la MISMA posición con los ajustes nuevos: el chunk
      // huérfano apenas sonó (milisegundos), así que re-arrancar ESE chunk es
      // imperceptible — pero re-arrancar el párrafo desde cero re-leía al
      // usuario todo lo ya escuchado (bug de campo 2026-07-22). GEMELO de la
      // rama stale del endCallback (M1): ambos continúan, nunca retroceden.
      if (!staleChain || store.generationId !== staleChain.gen) {
        pendingNextChainRef.current = null;
        playerAgent.fullStop();
        if (meta.paragraphAdvance) {
          // Cruce de párrafo: el huérfano era el chunk 0 del párrafo NUEVO →
          // retomar ahí mismo (avanzar el store y cargar desde el inicio).
          store.nextParagraph(useDocumentStore.getState().doc || doc);
        }
        const s2 = usePlaybackStore.getState();
        // Mismo párrafo: el huérfano era chunks[nextIndex] de la cadena vigente
        // → continuar exactamente en ese chunk.
        const startChunk = !meta.paragraphAdvance && staleChain ? staleChain.nextIndex : 0;
        const paragraph = doc.chapters[s2.chapterIndex]?.paragraphs[s2.paragraphIndex];
        if (paragraph) void loadAndPlayParagraph(paragraph, s2.voiceId, s2.speed, s2.generationId, startChunk);
        return;
      }

      // Duración del chunk que arranca (para el position state): fin de la
      // última palabra según sus timings.
      const lastT = timings[timings.length - 1];
      if (lastT) updatePositionState(lastT.offsetMs + lastT.durationMs, 0);

      if (meta.paragraphAdvance) {
        const nextChain = pendingNextChainRef.current!;
        pendingNextChainRef.current = null;
        chainRef.current = nextChain;
        store.nextParagraph(useDocumentStore.getState().doc || doc);
        store.setWordIndex(0);
        store.setChunkPos(0, nextChain.chunks.length);
        persistChunkProgress(0);
        setParagraphTiming(meta.paragraphId, { status: 'ready', timings });
        void queueUpcoming(nextChain);
        return;
      }
      const chain = chainRef.current!;
      const played = chain.chunks[chain.nextIndex - 1];
      if (played) {
        chain.wordOffset += played.text.split(/\s+/).filter(Boolean).length;
      }
      chain.nextIndex += 1;
      usePlaybackStore.getState().setChunkPos(chain.nextIndex - 1, chain.chunks.length);
      persistChunkProgress(chain.nextIndex - 1);
      // Re-afirma 'ready' con los timings del chunk que REALMENTE arrancó (mismo
      // contrato que playChunkFromChain): si algo degradó el estado del párrafo
      // (pre-carga tardía, error de warm), el karaoke se recupera en el
      // siguiente cruce de chunk en vez de quedar apagado todo el párrafo.
      setParagraphTiming(meta.paragraphId, { status: 'ready', timings });
      void queueUpcoming(chain);
    });

    // play() rechazado (background de Android, autoplay): UI honesta en pausa
    // — el siguiente gesto o el control de Media Session reanudan.
    // EXCEPCIÓN en background: un play() post-fetch en frontera de chunk sin
    // pre-encolado puede rechazarse con pantalla apagada aunque el elemento ya
    // esté desbloqueado; ahí un ÚNICO reintento vía resume() (que trae su
    // propia verificación diferida) suele revivir la cadena. Si el reintento
    // también falla, playBlockedCallback vuelve a entrar y esta vez (ventana de
    // 10s agotada... aún vigente) cae a la pausa honesta de siempre.
    playerAgent.setPlayBlockedCallback(() => {
      diag('playblocked-cb', { vis: document.visibilityState });
      if (
        document.visibilityState === 'hidden' &&
        usePlaybackStore.getState().isPlaying &&
        Date.now() - bgRetryAtRef.current > 10_000
      ) {
        bgRetryAtRef.current = Date.now();
        diag('playblocked-bg-retry');
        playerAgent.resume();
        return;
      }
      usePlaybackStore.getState().pause();
      setPlayBlocked(true);
    });

    // Pausa EXTERNA del elemento. Llega por interrupción del sistema (llamada,
    // Siri, otra app tomó el audio) pero TAMBIÉN por la pausa del USUARIO
    // ejecutada por el SO — desconectar AirPods/cambio de ruta pausa el
    // elemento directamente SIN pasar por Media Session — y desde el evento
    // `pause` son indistinguibles. Un auto-resume aquí pelea contra la pausa
    // del usuario (reanuda por la bocina al quitarse los audífonos), así que
    // la respuesta es pausa HONESTA: pause() a nivel MOTOR (fija
    // _intentionallyPaused y cancela el auto-resume que WebKit deja encolado
    // para el fin de la interrupción — sin esto queda el zombi inverso: audio
    // sonando con la UI en pausa) + store en pausa, sin banner de bloqueo. El
    // ▶ de la pantalla de bloqueo (Media Session play → handlePlayPause →
    // resume) reanuda cuando el usuario quiera; al bajar isPlaying, el
    // watchdog de foreground tampoco interviene.
    playerAgent.setSystemPauseCallback(() => {
      if (!usePlaybackStore.getState().isPlaying) return;
      diag('syspause-consolidada');
      playerAgent.pause();
      usePlaybackStore.getState().pause();
    });

    playerAgent.setErrorCallback(() => {
      const chain = chainRef.current;
      const gen = chain ? chain.gen : usePlaybackStore.getState().generationId;
      if (usePlaybackStore.getState().generationId !== gen) return;
      setBuffering(false);
      skipToNextAfterError(gen);
    });

    // Al terminar el audio: siguiente CHUNK del párrafo si la cadena tiene
    // más; si no, auto-advance al siguiente párrafo.
    playerAgent.setEndCallback(() => {
      const chain = chainRef.current;
      if (chain && chain.nextIndex < chain.chunks.length &&
          usePlaybackStore.getState().generationId === chain.gen) {
        // Acumula las palabras del chunk que acaba de sonar para el karaoke.
        const played = chain.chunks[chain.nextIndex - 1];
        if (played) {
          chain.wordOffset += played.text.split(/\s+/).filter(Boolean).length;
        }
        void playChunkFromChain();
        return;
      }
      // M1: llegamos a la rama de AVANCE. El caso legítimo (fin de párrafo sin
      // pre-encolado, avance normal) llega aquí con la MISMA generación de la
      // cadena. Si la generación ya NO es la vigente (cambio de voz/velocidad a
      // media párrafo, sin pre-encolado que interceptar), hay dos casos:
      //
      // a) Al párrafo le QUEDAN chunks → continuar el MISMO párrafo desde el
      //    chunk pendiente (chain.nextIndex) con los ajustes nuevos. Los índices
      //    de chunk son estables entre velocidades (el chunker corta por texto),
      //    así que NO se re-lee nada de lo ya escuchado.
      // b) El párrafo ya TERMINÓ (nextIndex agotado) → caer a la rama de avance
      //    normal de abajo, que ya usa voz/velocidad/generación frescas del
      //    store. Re-arrancar aquí el "párrafo actual" repetía completo el
      //    párrafo recién escuchado con la velocidad nueva (bug de campo
      //    2026-07-22): cambiar velocidad NUNCA debe retroceder al usuario.
      //
      // chain.paragraph (no los índices del store) porque un bump sin navegación
      // solo viene de voz/velocidad: el párrafo vigente ES el de la cadena.
      if (chain && usePlaybackStore.getState().generationId !== chain.gen &&
          chain.nextIndex < chain.chunks.length) {
        playerAgent.fullStop();
        const s2 = usePlaybackStore.getState();
        void loadAndPlayParagraph(chain.paragraph, s2.voiceId, s2.speed, s2.generationId, chain.nextIndex);
        return;
      }
      const store = usePlaybackStore.getState();
      const currentDoc = useDocumentStore.getState().doc || doc;
      if (!currentDoc) {
        store.stop();
        return;
      }
      const prevCh = store.chapterIndex;
      const prevPar = store.paragraphIndex;
      store.nextParagraph(currentDoc);
      const after = usePlaybackStore.getState();
      // nextParagraph is a no-op at end of document → stop playback in the store
      if (after.chapterIndex === prevCh && after.paragraphIndex === prevPar) {
        after.stop();
        return;
      }
      const chapter = currentDoc.chapters[after.chapterIndex];
      const paragraph = chapter?.paragraphs[after.paragraphIndex];
      if (paragraph) {
        loadAndPlayParagraph(paragraph, store.voiceId, store.speed, store.generationId);
      } else {
        usePlaybackStore.getState().stop();
      }
    });

    return () => {
      playerAgent.destroy();
    };
  }, [doc]);

  return (
    <div
      className={`fp-player${isPlaying ? ' is-playing' : ''}${controlsHidden ? ' is-hidden' : ''}`}
      onClick={kickHideTimer}
      onPointerDown={kickHideTimer}
    >
      <div className="fp-transport">
        <button
          className="fp-chapbtn"
          onClick={(e) => { e.stopPropagation(); kickHideTimer(); handlePrevChapter(); }}
          disabled={isBuffering || chapterIndex === 0}
          title="Capítulo anterior"
          aria-label="Capítulo anterior"
        >
          Cap −
        </button>
        <button className="fp-round" onClick={(e) => { e.stopPropagation(); kickHideTimer(); handlePrev(); }} disabled={isBuffering} title="Párrafo anterior" aria-label="Párrafo anterior">⏮︎</button>
        <button className="fp-play" onClick={(e) => { e.stopPropagation(); kickHideTimer(); handlePlayPause(); }} disabled={isBuffering} aria-label={isPlaying ? 'Pausar' : 'Reproducir'}>
          {isBuffering ? <IconSpinner /> : isPlaying ? '❚❚' : <IconPlay />}
        </button>
        <button className="fp-round" onClick={(e) => { e.stopPropagation(); kickHideTimer(); handleNext(); }} disabled={isBuffering} title="Párrafo siguiente" aria-label="Párrafo siguiente">⏭︎</button>
        <button
          className="fp-chapbtn"
          onClick={(e) => { e.stopPropagation(); kickHideTimer(); handleNextChapter(); }}
          disabled={isBuffering || chapterIndex >= doc.chapters.length - 1}
          title="Capítulo siguiente"
          aria-label="Capítulo siguiente"
        >
          Cap +
        </button>
      </div>

      {playBlocked && (
        <div className="fp-blocked" role="status">
          El navegador bloqueó el audio. Toca ▶ otra vez; si sigue mudo, revisa el
          interruptor de silencio del iPhone y el volumen.
        </div>
      )}

      <div className="fp-wave" aria-hidden="true">
        {WAVE_BARS.map((h, i) => (
          <span key={i} style={{ height: `${h}px`, animationDelay: `${i * 0.09}s` }} />
        ))}
      </div>

      <div className="fp-spacer" />

      <VoiceSelector onInteract={kickHideTimer} />

      <div className="fp-sep">
        <SpeedControl onInteract={kickHideTimer} />
      </div>

      {!isTouchDevice && (
        <label className="fp-sep fp-vol" title="Volumen">
          <span className="fp-vol-label" aria-hidden="true">vol</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={volume}
            aria-label="Volumen"
            onChange={(e) => { setVolume(Number(e.target.value)); kickHideTimer(); }}
          />
        </label>
      )}
    </div>
  );
}
