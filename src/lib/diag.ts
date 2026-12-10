// ── Caja negra de diagnóstico de campo ────────────────────────────────────
// Ring buffer de eventos del ciclo de reproducción, persistido en localStorage
// para sobrevivir al cierre de la PWA. Motivación (2026-08-26): dos fixes de
// background muertos en campo sin saber QUÉ pasa en el dispositivo — este
// trace convierte "sigue sin funcionar" en una secuencia exacta de eventos
// (pause/play/visibility/fronteras/fetches) con timestamps, consultable desde
// el panel de sync y copiable para pegar en el chat de soporte.
//
// Reglas: cero dependencias, escrituras throttled (no bloquear el hilo en
// background), y NUNCA lanzar — el diagnóstico jamás debe romper la app.

const KEY = 'folio-diag';
const MAX_EVENTS = 300;
const FLUSH_MS = 1500;

interface DiagEvent {
  t: number; // epoch ms
  tag: string;
  data?: string;
}

let buf: DiagEvent[] = [];
let flushTimer = 0;
let loaded = false;

function loadOnce(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) buf = JSON.parse(raw) as DiagEvent[];
    if (!Array.isArray(buf)) buf = [];
  } catch {
    buf = [];
  }
}

function flush(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(buf));
  } catch {
    /* storage lleno/bloqueado: el buffer en memoria sigue vivo */
  }
}

/** Registra un evento. `data` corto (se trunca a 200 chars). */
export function diag(tag: string, data?: unknown): void {
  try {
    loadOnce();
    const ev: DiagEvent = { t: Date.now(), tag };
    if (data !== undefined) {
      const s = typeof data === 'string' ? data : JSON.stringify(data);
      ev.data = s.length > 200 ? s.slice(0, 200) + '…' : s;
    }
    buf.push(ev);
    if (buf.length > MAX_EVENTS) buf = buf.slice(buf.length - MAX_EVENTS);
    // Flush inmediato en eventos de transición (pueden ser lo último que corra
    // antes de un freeze de JS); throttled para el resto.
    // Los sw-* preceden a una recarga (actualización): sin flush inmediato se
    // perdían y el rastro del update quedaba vacío.
    if (tag.startsWith('vis:') || tag.startsWith('pau') || tag.startsWith('freeze') || tag.startsWith('sw-')) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = 0;
      }
      flush();
      return;
    }
    if (!flushTimer) {
      flushTimer = window.setTimeout(() => {
        flushTimer = 0;
        flush();
      }, FLUSH_MS);
    }
  } catch {
    /* nunca romper la app por diagnóstico */
  }
}

/** Trace legible para copiar/pegar: versión + eventos con hora local. */
export function getDiagText(): string {
  loadOnce();
  const head = `Folio ${__APP_COMMIT__} (build ${__APP_BUILDTIME__}) — ${navigator.userAgent}`;
  const lines = buf.map((e) => {
    const d = new Date(e.t);
    const hh = d.toTimeString().slice(0, 8) + '.' + String(e.t % 1000).padStart(3, '0');
    return `${hh} ${e.tag}${e.data ? ' ' + e.data : ''}`;
  });
  return [head, ...lines].join('\n');
}

export function clearDiag(): void {
  buf = [];
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* best-effort */
  }
}

/** Commit desplegado, para confirmar en campo qué versión corre el dispositivo. */
export function appVersion(): string {
  return `${__APP_COMMIT__} · ${__APP_BUILDTIME__}`;
}

let globalsHooked = false;

/** Engancha los eventos globales del ciclo de vida de la página. Idempotente;
 *  llamar una vez desde main.tsx. */
export function initDiagGlobals(): void {
  if (globalsHooked || typeof document === 'undefined') return;
  globalsHooked = true;
  diag('boot', appVersion());
  document.addEventListener('visibilitychange', () =>
    diag('vis:' + document.visibilityState),
  );
  window.addEventListener('pagehide', () => diag('pagehide'));
  window.addEventListener('pageshow', (e) =>
    diag('pageshow', (e as PageTransitionEvent).persisted ? 'bfcache' : 'fresh'),
  );
  // freeze/resume (Page Lifecycle API): Safari no los emite hoy, pero si algún
  // motor los da, son la evidencia directa del congelamiento.
  document.addEventListener('freeze' as never, () => diag('freeze'));
  document.addEventListener('resume' as never, () => diag('resume'));
  window.addEventListener('online', () => diag('online'));
  window.addEventListener('offline', () => diag('offline'));
}
