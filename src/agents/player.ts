import { WordTiming } from '../types';
import { MseEngine } from './mse-player';
import { unlockAudio, primeAudioSession } from '../lib/ios-audio';
import { diag } from '../lib/diag';
import type {
  PlaybackEngine,
  WordChangeCallback,
  EndCallback,
  ErrorCallback,
  ChunkStartCallback,
  PlayBlockedCallback,
  SystemPauseCallback,
  QueuedChunkMeta,
} from './playback-engine';

// Re-export de los tipos del motor para no romper imports existentes.
export type {
  PlaybackEngine,
  WordChangeCallback,
  EndCallback,
  ErrorCallback,
  ChunkStartCallback,
  PlayBlockedCallback,
  SystemPauseCallback,
  QueuedChunkMeta,
} from './playback-engine';

// ── PlayerAgent sobre <audio> ─────────────────────────────────────────────
// Reproduce el MP3 crudo en un HTMLAudioElement en vez de decodificarlo con
// Web Audio API. Motivos:
// - BACKGROUND AUDIO: iOS suspende el AudioContext al bloquear la pantalla,
//   pero mantiene sonando un <audio>; con esto la app funciona como audiolibro
//   real en iPhone (con Media Session para los controles de pantalla bloqueada).
// - Memoria/CPU: se evita inflar cada MP3 (~35 KB) a PCM (~2-4 MB) y el paso
//   de decodificación por párrafo.
// El karaoke se sincroniza leyendo audio.currentTime en un rAF (resolución
// sobrada para resaltar palabras).

export class PlayerAgent implements PlaybackEngine {
  private audio: HTMLAudioElement | null = null;
  private objectUrl: string | null = null;
  private _volume: number = 1;
  private wordCallback: WordChangeCallback | null = null;
  private endCallback: EndCallback | null = null;
  private errorCallback: ErrorCallback | null = null;
  private chunkStartCallback: ChunkStartCallback | null = null;
  private playBlockedCallback: PlayBlockedCallback | null = null;
  private _currentParagraphId: string | null = null;
  private _timings: WordTiming[] = [];
  private _rafId: number = 0;
  // Chunk siguiente PRE-ENCOLADO (object URL ya creado): en `ended` se hace el
  // swap src+play() SÍNCRONO, sin fetch ni limpieza intermedia. Clave para
  // Android: un play() encadenado dentro del handler de `ended` sobre el mismo
  // <audio> ya desbloqueado sí se permite en background; el ciclo anterior
  // (fetch async → removeAttribute → load → play) se bloqueaba al minimizar.
  private queuedUrl: string | null = null;
  private queuedTimings: WordTiming[] = [];
  private queuedMeta: QueuedChunkMeta | null = null;

  // iOS: true cuando el <audio> ya fue activado por un gesto (clip mudo).
  private _unlocked = false;

  // Interrupciones del sistema (llamada/Siri/otra app): distinguir la pausa
  // EXTERNA de la propia. El evento `pause` del elemento también acompaña al
  // fin natural del chunk (ahí `ended` ya es true) y a nuestras paradas
  // (pause/fullStop, marcadas con este flag); solo se reporta la pausa que no
  // pedimos nosotros con contenido vivo.
  private _intentionallyPaused = true;
  private systemPauseCallback: SystemPauseCallback | null = null;
  // Timers de la ventana de gracia de pausa externa y de la verificación
  // diferida de resume; se desarman en 'playing', pause(), load() y fullStop()
  // para que un timer viejo no tumbe un chunk nuevo.
  private _systemPauseGraceId = 0;
  private _resumeVerifyId = 0;

  private getAudio(): HTMLAudioElement {
    if (!this.audio) {
      this.audio = new Audio();
      this.audio.preload = 'auto';
      // iOS: reproducir inline (sin fullscreen).
      this.audio.setAttribute('playsinline', 'true');
      this.audio.volume = this._volume;
      // Momento de la última transición visible→hidden: discrimina la pausa
      // por BLOQUEO DE PANTALLA (llega pegada a esa transición) de la pausa de
      // usuario por cambio de ruta (AirPods), que ocurre sin transición reciente.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          this._lastHiddenAt = Date.now();
          this._lockResumeAttempts = 0;
        }
      });
      // Una pausa EXTERNA tiene dos destinos (verificado en campo 2026-08-26:
      // al bloquear pantalla WebKit pausa el <audio> de la PWA y NO lo reanuda
      // solo — esperar pasivamente el auto-resume no funciona):
      //  • Correlacionada con el bloqueo (hidden hace <2.5s): reanudar ACTIVO
      //    con play() síncrono dentro del propio evento — es la única ventana
      //    de CPU garantizada antes de que iOS congele el JS. Máx 3 intentos
      //    por transición para no pelear con una pausa real.
      //  • No correlacionada (AirPods, Siri, otra app): gracia corta y pausa
      //    honesta — exactamente el caso que protege el fix A.
      this.audio.addEventListener('pause', () => {
        const a = this.audio;
        if (!a) return;
        if (this._intentionallyPaused || !this._currentParagraphId || a.ended) {
          if (a.ended) diag('pause-fin-natural');
          return;
        }
        diag('pause-ext', {
          ct: a.currentTime.toFixed(1),
          lock: this._lockCorrelated(),
          att: this._lockResumeAttempts,
          vis: document.visibilityState,
          dtHidden: Date.now() - this._lastHiddenAt,
        });
        if (this._lockCorrelated() && this._lockResumeAttempts < 3) {
          this._lockResumeAttempts++;
          primeAudioSession();
          void a.play().then(
            () => {
              diag('lockresume-resuelto', { paused: this.audio?.paused });
              this.scheduleResumeVerification(false);
            },
            (e) => {
              diag('lockresume-rechazado', String(e?.name || e));
              this._armSystemPauseGrace();
            },
          );
          return;
        }
        this._armSystemPauseGrace();
      });
      // Audio sonando de verdad: desarma la gracia de pausa externa y la
      // verificación diferida pendientes.
      this.audio.addEventListener('playing', () => {
        diag('playing', { ct: this.audio?.currentTime?.toFixed(1) });
        this._clearPendingVerifications();
      });
    }
    return this.audio;
  }

  private _lastHiddenAt = 0;
  private _lockResumeAttempts = 0;

  private _lockCorrelated(): boolean {
    return (
      document.visibilityState === 'hidden' && Date.now() - this._lastHiddenAt < 2500
    );
  }

  /** Gracia corta antes de consolidar una pausa externa: si en ~1.2s llega
   *  'playing', no pasó nada; al expirar, si el bloqueo de pantalla ocurrió en
   *  el intermedio (pause ANTES que visibilitychange), se intenta la
   *  reanudación activa; si no, pausa honesta. */
  private _armSystemPauseGrace(): void {
    if (this._systemPauseGraceId) return;
    this._systemPauseGraceId = window.setTimeout(() => {
      this._systemPauseGraceId = 0;
      const el = this.audio;
      if (!el || this._intentionallyPaused || !this._currentParagraphId) return;
      if (!el.paused || el.ended) return;
      diag('gracia-expira', { lock: this._lockCorrelated(), att: this._lockResumeAttempts });
      if (this._lockCorrelated() && this._lockResumeAttempts < 3) {
        this._lockResumeAttempts++;
        void el.play().then(
          () => this.scheduleResumeVerification(false),
          () => this.systemPauseCallback?.(),
        );
        return;
      }
      diag('pausa-honesta');
      this.systemPauseCallback?.();
    }, 1200);
  }

  private _clearPendingVerifications(): void {
    if (this._systemPauseGraceId) {
      clearTimeout(this._systemPauseGraceId);
      this._systemPauseGraceId = 0;
    }
    if (this._resumeVerifyId) {
      clearTimeout(this._resumeVerifyId);
      this._resumeVerifyId = 0;
    }
  }

  /**
   * iOS: activa el elemento con el gesto del usuario. Sin esto, el `play()`
   * real (que ocurre DESPUÉS del fetch TTS, ya fuera del gesto) es rechazado
   * por Safari con NotAllowedError y la app queda en ▶ sin leer. Ver
   * src/lib/ios-audio.ts. Idempotente y síncrono en su parte crítica.
   */
  unlock(): void {
    const audio = this.getAudio();
    if (this._unlocked) {
      primeAudioSession();
      return;
    }
    void unlockAudio(audio).then((ok) => {
      if (ok) this._unlocked = true;
    });
  }

  /** Carga un párrafo: partes MP3 crudas (stream MPEG concatenable) + timings. */
  // durationMs se ignora en el motor clásico (el <audio> conoce su propia
  // duración); se acepta solo para cumplir la interfaz PlaybackEngine.
  load(paragraphId: string, mp3Parts: ArrayBuffer[], timings: WordTiming[], _durationMs?: number): void {
    this.fullStop();
    this._currentParagraphId = paragraphId;
    this._timings = timings;

    const audio = this.getAudio();
    const blob = new Blob(mp3Parts, { type: 'audio/mpeg' });
    this.objectUrl = URL.createObjectURL(blob);
    audio.src = this.objectUrl;

    audio.onended = () => {
      cancelAnimationFrame(this._rafId);
      diag('ended', { queued: !!this.queuedUrl, vis: document.visibilityState });
      // Si hay un chunk pre-encolado, el swap es SÍNCRONO aquí dentro del
      // handler de `ended`: mismo elemento, sin limpieza ni fetch de por medio.
      if (this.queuedUrl && this.queuedMeta) {
        const meta = this.queuedMeta;
        if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
        this.objectUrl = this.queuedUrl;
        this._timings = this.queuedTimings;
        this._currentParagraphId = meta.paragraphId;
        this.queuedUrl = null;
        this.queuedTimings = [];
        this.queuedMeta = null;
        audio.src = this.objectUrl;
        this._intentionallyPaused = false;
        void audio.play().catch((e) => {
          diag('swap-play-rechazado', String(e?.name || e));
          this.playBlockedCallback?.();
        });
        this._startWordTracking();
        this.chunkStartCallback?.(meta, this._timings);
        return;
      }
      // Fin natural sin cola: limpia estado para que getCurrentPositionMs()
      // regrese 0 (handlePlayPause no debe intentar resume de un audio
      // terminado) y delega el avance al endCallback.
      this._currentParagraphId = null;
      this._timings = [];
      this.endCallback?.();
    };

    // Un MP3 corrupto/truncado (upstream frágil) hace que el <audio> emita
    // `error` (code 4 / duration NaN) y NUNCA dispare `ended`: sin este handler
    // la reproducción se quedaba muerta en silencio, sin avanzar ni reintentar,
    // y el usuario veía ▶ sin sonido y sin error visible. Lo enrutamos a la
    // recuperación del PlayerBar (reintentar/saltar) igual que un chunk fallido.
    audio.onerror = () => {
      diag('audio-error', { code: this.audio?.error?.code });
      this._currentParagraphId = null;
      this._timings = [];
      cancelAnimationFrame(this._rafId);
      this.errorCallback?.();
    };
  }

  play(): void {
    const audio = this.audio;
    if (!audio || !this._currentParagraphId) return;
    // Re-afirmar la sesión 'playback' (idempotente): tras volver de background
    // iOS puede haberla degradado y sin ella no hay exención de background.
    primeAudioSession();
    // Un rechazo (autoplay/background) ya no es silencioso: se notifica para
    // que la UI quede en pausa honesta en vez de "reproduciendo" mudo.
    this._intentionallyPaused = false;
    void audio.play().catch((e) => {
      diag('play-rechazado', String(e?.name || e));
      this.playBlockedCallback?.();
    });
    this._startWordTracking();
  }

  /** Pre-encola el SIGUIENTE chunk (object URL creado desde ya). Reemplaza
   *  cualquier encolado previo. Se consume en `ended`; fullStop lo limpia. */
  queueNext(mp3Parts: ArrayBuffer[], timings: WordTiming[], meta: QueuedChunkMeta, _durationMs?: number): void {
    this.clearQueued();
    const blob = new Blob(mp3Parts, { type: 'audio/mpeg' });
    this.queuedUrl = URL.createObjectURL(blob);
    this.queuedTimings = timings;
    this.queuedMeta = meta;
  }

  // A5: no-op en el motor clásico. Reasigna `src` por chunk (no hay stream
  // continuo ni "buffer drenado a la espera de más datos"), así que no necesita
  // saber de fetches en vuelo para distinguir un underrun del fin del párrafo.
  setExpectingMore(_expecting: boolean): void {
    /* no-op */
  }

  private clearQueued(): void {
    if (this.queuedUrl) {
      URL.revokeObjectURL(this.queuedUrl);
      this.queuedUrl = null;
    }
    this.queuedTimings = [];
    this.queuedMeta = null;
  }

  pause(): void {
    this._intentionallyPaused = true;
    this._clearPendingVerifications();
    this.audio?.pause();
    cancelAnimationFrame(this._rafId);
  }

  resume(): void {
    // El handler `play` de Media Session (pantalla de bloqueo) llega aquí:
    // audio.play() reanuda incluso desde background en iOS.
    const audio = this.audio;
    if (!audio || !this._currentParagraphId) return;
    primeAudioSession();
    this._intentionallyPaused = false;
    // Si iOS rechaza la reanudación (sin gesto vigente), se enruta a
    // playBlockedCallback para que la UI quede en pausa honesta — igual que
    // play(); antes se tragaba el rechazo y el store seguía "sonando" en falso.
    // Y si la promesa RESUELVE sin reanudar de verdad (semántica de interrupción
    // de WebKit: durante una interrupción activa play() puede resolver con el
    // elemento aún pausado), la verificación diferida lo detecta y cae a la
    // misma pausa honesta — a nivel motor, para cancelar además el auto-resume
    // que WebKit deja encolado para el fin de la interrupción. El delay corto
    // aprovecha la ventana de CPU que iOS da tras el comando de Media Session.
    void audio.play().then(
      () => this.scheduleResumeVerification(),
      () => this.playBlockedCallback?.(),
    );
    this._startWordTracking();
  }

  /** Verificación diferida post-resume: si tras ~1.5s el elemento sigue pausado
   *  sin que nadie pidiera pausa, el play() "exitoso" fue un no-op de
   *  interrupción. Antes de rendirse, UN reintento de play() (la interrupción
   *  pudo terminar entre el comando de Media Session y el timeout); si el
   *  reintento tampoco arranca → pausa honesta (motor + UI vía
   *  playBlockedCallback). El evento 'playing' desarma la verificación. */
  private scheduleResumeVerification(retryLeft = true): void {
    if (this._resumeVerifyId) clearTimeout(this._resumeVerifyId);
    this._resumeVerifyId = window.setTimeout(() => {
      this._resumeVerifyId = 0;
      const a = this.audio;
      if (!a || this._intentionallyPaused || !this._currentParagraphId) return;
      if (!a.paused) return;
      if (retryLeft) {
        // Vigencia: si el rechazo llega DESPUÉS de un load()/next (AbortError
        // sobre el mismo elemento), no debe pausar el chunk nuevo.
        const pid = this._currentParagraphId;
        void a.play().then(
          () => this.scheduleResumeVerification(false),
          () => {
            if (this._intentionallyPaused || this._currentParagraphId !== pid) return;
            this.pause();
            this.playBlockedCallback?.();
          },
        );
        return;
      }
      this.pause();
      this.playBlockedCallback?.();
    }, 1500);
  }

  setVolume(volume: number): void {
    this._volume = Math.max(0, Math.min(1, volume));
    if (this.audio) this.audio.volume = this._volume;
  }

  getVolume(): number {
    return this._volume;
  }

  fullStop(): void {
    cancelAnimationFrame(this._rafId);
    this._intentionallyPaused = true;
    this._clearPendingVerifications();
    if (this.audio) {
      // Desata onended/onerror ANTES de parar: un stop manual (next/prev/reload)
      // no debe disparar el end callback ni la recuperación de error (quitar el
      // src y llamar load() emite un `error` espurio que dispararía un salto).
      this.audio.onended = null;
      this.audio.onerror = null;
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.clearQueued();
    this._currentParagraphId = null;
    this._timings = [];
  }

  getCurrentPositionMs(): number {
    // audio.currentTime se congela en pausa y se limpia tras onended/fullStop,
    // así que el contrato es idéntico al del motor Web Audio anterior.
    if (!this._currentParagraphId || !this.audio) return 0;
    return Math.max(0, this.audio.currentTime * 1000);
  }

  setWordChangeCallback(cb: WordChangeCallback): void {
    this.wordCallback = cb;
  }

  setChunkStartCallback(cb: ChunkStartCallback): void {
    this.chunkStartCallback = cb;
  }

  setPlayBlockedCallback(cb: PlayBlockedCallback): void {
    this.playBlockedCallback = cb;
  }

  setSystemPauseCallback(cb: SystemPauseCallback): void {
    this.systemPauseCallback = cb;
  }

  isPlayingAudio(): boolean {
    return !!this.audio && !this.audio.paused && !this.audio.ended && !!this._currentParagraphId;
  }

  setEndCallback(cb: EndCallback): void {
    this.endCallback = cb;
  }

  setErrorCallback(cb: ErrorCallback): void {
    this.errorCallback = cb;
  }

  destroy(): void {
    this.fullStop();
    // A2: anula los callbacks registrados. El motor es un SINGLETON compartido;
    // si un fetch TTS en vuelo de un PlayerBar ya desmontado resolviera y
    // llamara load(), sin esto los callbacks viejos (endCallback/chunkStart/
    // error) revivirían la cadena del libro cerrado. El PlayerBar que se monte
    // de nuevo re-registra los suyos en su useEffect (orden seguro en StrictMode:
    // cleanup→destroy→efecto vuelve a registrar).
    this.wordCallback = null;
    this.endCallback = null;
    this.errorCallback = null;
    this.chunkStartCallback = null;
    this.playBlockedCallback = null;
    this.systemPauseCallback = null;
    this.audio = null;
    // El elemento se descarta: el próximo necesita su propio gesto.
    this._unlocked = false;
    this._intentionallyPaused = true;
  }

  private _startWordTracking(): void {
    cancelAnimationFrame(this._rafId);
    const tick = () => {
      const ms = this.getCurrentPositionMs();
      if (this._timings.length > 0) {
        const idx = this._timings.findIndex(
          (t) => ms >= t.offsetMs && ms < t.offsetMs + t.durationMs
        );
        if (idx >= 0) {
          // Emite el wordIndex del TOKEN FUENTE (alineado por tts-client), NO la
          // posición ordinal del array: Edge devuelve timings que no coinciden
          // 1:1 con tokens \S+, y usar el ordinal rompía el karaoke (K3).
          this.wordCallback?.(this._timings[idx].wordIndex);
        }
      }
      if (this._currentParagraphId) {
        this._rafId = requestAnimationFrame(tick);
      }
    };
    this._rafId = requestAnimationFrame(tick);
  }
}

// ── Selección de motor por CAPACIDAD (no por user-agent) ──────────────────
// Se usa el motor MSE (stream continuo, sobrevive a la pantalla apagada en
// Android) cuando el navegador soporta MediaSource real con 'audio/mpeg'.
// CAUSA RAÍZ DE CAMPO 2026-08-26: iOS moderno (17.1+) SÍ expone el MediaSource
// clásico en iPhone, así que el gate anterior ("en iPhone el MediaSource
// clásico no existe") dejó de sostenerse tras actualizar el teléfono y el
// iPhone cayó al MseEngine — el motor diseñado para Android. En background,
// iOS congela el JS del que dependen appendBuffer/timeupdate/fetch del MSE:
// el SourceBuffer se drena y el audio muere en segundos (en 'waiting', SIN
// evento 'pause' — por eso ningún fix basado en 'pause' disparó jamás), tanto
// al bloquear pantalla como al cambiar de app. Regla nueva: la PRESENCIA de
// ManagedMediaSource en un dispositivo táctil identifica WebKit-iOS/iPadOS →
// motor clásico SIEMPRE (el único que sobrevive el background ahí, verificado
// en campo jul/ago 2026). Escape hatches: localStorage folio-engine=classic|mse.
function selectEngine(): PlaybackEngine {
  try {
    const forced = typeof localStorage !== 'undefined' && localStorage.getItem('folio-engine');
    if (forced === 'classic') {
      diag('engine', 'classic (forzado)');
      return new PlayerAgent();
    }
    if (forced === 'mse') {
      diag('engine', 'mse (forzado)');
      return new MseEngine();
    }
  } catch {
    /* localStorage bloqueado (modo privado): sigue con detección por capacidad. */
  }

  const hasWindow = typeof window !== 'undefined';
  const hasRealMediaSource =
    hasWindow &&
    'MediaSource' in window &&
    typeof MediaSource !== 'undefined' &&
    typeof MediaSource.isTypeSupported === 'function' &&
    MediaSource.isTypeSupported('audio/mpeg');
  // WebKit táctil (iPhone/iPad): ManagedMediaSource presente + multitouch.
  // Ahí el MSE clásico existe pero NO tiene exención de background → clásico.
  // El !('chrome' in window) evita el espejo del bug de hoy: si Chrome Android
  // llega a exponer ManagedMediaSource, NO debe caer al clásico (perdería su
  // supervivencia de background, que ahí la da el MSE).
  const webkitTouch =
    hasWindow &&
    'ManagedMediaSource' in window &&
    navigator.maxTouchPoints > 1 &&
    !('chrome' in window);

  if (hasRealMediaSource && !webkitTouch) {
    diag('engine', { pick: 'mse', mse: true, touch: navigator.maxTouchPoints });
    return new MseEngine();
  }
  diag('engine', { pick: 'classic', mse: hasRealMediaSource, webkitTouch });
  return new PlayerAgent();
}

export const playerAgent: PlaybackEngine = selectEngine();
