/// <reference types="vite-plugin-pwa/client" />
// Detección de versión nueva de la PWA. Antes (registerType 'autoUpdate') el
// service worker nuevo quedaba "waiting" y tomaba control solo tras cerrar y
// abrir la app DOS veces — testers (y Ernesto) probaban builds viejos sin
// saberlo. Ahora el registro es 'prompt': cuando hay versión nueva se avisa a
// la UI (UpdateToast) y un toque activa el SW nuevo y recarga.

import { registerSW } from 'virtual:pwa-register';
import { diag } from './diag';

type Listener = () => void;

let needRefresh = false;
let sessionExpired = false;
let applying = false; // hay una actualización en curso (botón ocupado)
let applyFailed = false; // no se pudo activar: la UI pide cerrar y reabrir
const listeners = new Set<Listener>();
let registered = false;
// Registro del SW guardado al arrancar: getRegistration() puede quedarse
// colgado en WebKit standalone y el toque volvería a "no hacer nada".
let swRegistration: ServiceWorkerRegistration | null = null;
let swScriptUrl: string | null = null;

const notify = () => listeners.forEach((l) => l());

// Chequeo ACTIVO de updates (auditoría 2026-08-20): en modo 'prompt' sin esto,
// el update check solo corría en el registro inicial — una PWA instalada podía
// quedarse en una versión vieja indefinidamente sin mostrar nunca el toast.
const SW_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1h

// Marca de "intenté actualizar" (sobrevive a la recarga) con la versión de la
// PÁGINA que lo intentó. scriptURL no sirve (es /sw.js en todos los builds):
// tras recargar, si la página sigue en la MISMA versión y hay SW esperando, la
// activación falló → la UI lo dice en vez de volver a ofrecer el toque (bucle).
// Si la versión cambió, salió bien y la marca se borra.
const APPLY_MARK_KEY = 'folio-sw-apply';
const APPLY_MARK_TTL_MS = 2 * 60 * 1000;
const PAGE_BUILD = `${__APP_COMMIT__}@${__APP_BUILD_ID__}`;
const INSTALL_WAIT_MS = 30_000; // precache en 4G lento puede tardar
const ACTIVATE_WAIT_MS = 10_000;
const NETWORK_WAIT_MS = 10_000; // fetch de sw.js / registration.update()
const RELOAD_STALL_MS = 15_000; // tras pedir recargar, la página sigue visible

// Estado de la PÁGINA para decidir recargas sin adivinar:
let unloading = false; // pagehide: la recarga ya está en curso
let reloadStalled = false; // se pidió recargar y la página sigue viva y visible
// Hubo controllerchange en la vida de esta página: el SW que controla ya es
// otro y este JS es de la versión anterior → siempre hay que recargar.
let controllerChanged = false;

/** Promesa con tope de tiempo: en WebKit standalone y redes inestables
 *  fetch()/update() pueden no resolver nunca — el botón quedaría ocupado. */
function withTimeout<T>(p: Promise<T>, ms: number, why: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error(why)), ms);
    p.then(
      (v) => {
        window.clearTimeout(t);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(t);
        reject(e);
      },
    );
  });
}

function readApplyMark(): { at: number; from: string } | null {
  try {
    const raw = sessionStorage.getItem(APPLY_MARK_KEY);
    if (!raw) return null;
    const m = JSON.parse(raw) as { at: number; from: string };
    return Date.now() - m.at < APPLY_MARK_TTL_MS ? m : null;
  } catch {
    return null;
  }
}
function writeApplyMark(): void {
  try {
    sessionStorage.setItem(APPLY_MARK_KEY, JSON.stringify({ at: Date.now(), from: PAGE_BUILD }));
  } catch {
    /* best-effort */
  }
}
/** ¿Esta página es la MISMA versión que intentó actualizar hace un momento? */
function sameBuildAsLastAttempt(): boolean {
  const m = readApplyMark();
  return !!m && m.from === PAGE_BUILD;
}
function clearApplyMark(): void {
  try {
    sessionStorage.removeItem(APPLY_MARK_KEY);
  } catch {
    /* best-effort */
  }
}

// ÚNICA vía de recarga (la del toque y la de workbox-window vía onNeedReload):
// sin esto, controllerchange + el 'controlling' de workbox recargaban 2-3 veces.
// Una recarga pedida nunca se "des-pide": volver a llamar location.reload()
// reiniciaría una navegación lenta en curso. Si a los 15 s la página sigue
// visible y sin pagehide, la UI ofrece reintentar y ESE toque recarga directo.
let reloading = false;
let stallTimer = 0;
let stallCheckWhenVisible = false;

/** Revisa si la recarga pedida sigue sin ocurrir. Oculta → se revisa al volver
 *  a ser visible (no se pierde). Descargándose (pagehide) → no hay nada que hacer. */
function checkStall(): void {
  stallTimer = 0;
  if (unloading) return;
  if (document.visibilityState !== 'visible') {
    stallCheckWhenVisible = true;
    return;
  }
  diag('sw-reload-lenta');
  reloadStalled = true;
  applying = false;
  notify();
}

/** Vigilante de CADA recarga pedida (también la de reintento). */
function armStallWatch(): void {
  if (stallTimer) window.clearTimeout(stallTimer);
  stallCheckWhenVisible = false;
  stallTimer = window.setTimeout(checkStall, RELOAD_STALL_MS);
}

function guardedReload(why: string): void {
  if (reloading) return;
  reloading = true;
  diag('sw-apply-reload', why);
  window.location.reload();
  armStallWatch();
}

export function initSwUpdate(): void {
  if (registered) return; // idempotente
  registered = true;
  window.addEventListener('pagehide', () => {
    unloading = true;
  });
  // Restaurada desde bfcache: la página sigue viva, el vigilante vuelve a valer.
  window.addEventListener('pageshow', () => {
    unloading = false;
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && stallCheckWhenVisible) {
      stallCheckWhenVisible = false;
      checkStall();
    }
  });
  try {
    navigator.serviceWorker?.addEventListener('controllerchange', () => {
      controllerChanged = true;
    });
  } catch {
    /* sin SW */
  }
  try {
    registerSW({
      onNeedRefresh() {
        if (sameBuildAsLastAttempt()) {
          // Recargamos para actualizar y seguimos en la misma versión con un
          // SW esperando: la activación falló.
          if (!applyFailed) diag('sw-apply-failed', 'misma-version-tras-recargar');
          applyFailed = true;
        } else {
          // Versión nueva distinta del intento fallido (o sin intento): se
          // vuelve a ofrecer el toque normal.
          applyFailed = false;
        }
        diag('sw-need-refresh');
        needRefresh = true;
        notify();
      },
      // workbox-window recarga solo en 'controlling' si no hay onNeedReload:
      // se canaliza a la misma recarga con guard (una sola recarga).
      onNeedReload() {
        guardedReload('workbox-controlling');
      },
      onRegisteredSW(swUrl, registration) {
        if (!registration) return;
        swRegistration = registration;
        swScriptUrl = swUrl;
        // Marca de un intento: si la página ya es OTRA versión, salió bien y
        // se borra. Si es la misma y hay SW esperando, falló (también se revisa
        // en onNeedRefresh, que puede llegar antes o después que esto).
        const mark = readApplyMark();
        if (mark && (mark.from !== PAGE_BUILD || !registration.waiting)) {
          // Versión distinta, o nada esperando: no hay intento pendiente. Se
          // borra para que un deploy posterior no se lea como falla.
          diag('sw-apply-ok', `${mark.from} → ${PAGE_BUILD}`);
          clearApplyMark();
        } else if (mark && registration.waiting && !applyFailed) {
          diag('sw-apply-failed', 'misma-version-tras-recargar');
          applyFailed = true;
          notify();
        }
        const check = async () => {
          if (!navigator.onLine) return;
          // Fetch explícito ANTES de registration.update(): update() no expone
          // la respuesta HTTP, y detrás de Cloudflare Access un sw.js con la
          // sesión OTP expirada responde 302 → login, con lo que el update
          // check fallaba EN SILENCIO para siempre. redirect:'manual' convierte
          // ese 302 en un `opaqueredirect` observable → se avisa a la UI
          // ("sesión expirada") en vez de fallar mudo.
          let resp: Response | null = null;
          try {
            resp = await fetch(swUrl, { cache: 'no-store', redirect: 'manual' });
          } catch {
            return; // sin red / fallo transitorio: reintenta el próximo ciclo
          }
          if (resp.status === 200) {
            if (sessionExpired) {
              sessionExpired = false; // la sesión volvió: retira el aviso
              notify();
            }
            await registration.update().catch(() => {
              /* update check fallido: reintenta el próximo ciclo */
            });
          } else if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
            if (!sessionExpired) {
              sessionExpired = true;
              notify();
            }
          }
        };
        void check(); // al arrancar: detecta desde ya una sesión expirada
        setInterval(() => void check(), SW_CHECK_INTERVAL_MS);
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') void check();
        });
        // En PWA standalone de iOS, volver por app-switch puede restaurar desde
        // bfcache sin visibilitychange: pageshow cubre ese hueco.
        window.addEventListener('pageshow', () => void check());
      },
    });
  } catch {
    // sin service worker (dev sin PWA, navegador raro): la app funciona igual
  }
}

// Contrato useSyncExternalStore para el componente del toast.
export function subscribeSwUpdate(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function hasUpdate(): boolean {
  return needRefresh;
}

/** Hay una actualización aplicándose (el botón debe verse ocupado). */
export function isApplyingUpdate(): boolean {
  return applying;
}

/** La activación falló (o falló en el intento anterior a esta recarga). */
export function updateFailed(): boolean {
  return applyFailed;
}

/** Se pidió recargar y la página sigue aquí: la UI ofrece reintentar. */
export function reloadIsStalled(): boolean {
  return reloadStalled;
}

/** La sesión de Cloudflare Access expiró (el chequeo de sw.js recibe 302 al
 *  login): la PWA no puede ni actualizar ni hablar con la API hasta re-entrar.
 *  La UI debe ofrecer recargar — la navegación pasa por el login de Access. */
export function sessionNeedsLogin(): boolean {
  return sessionExpired;
}

/** ¿Hay un actualizador real disponible? Sin SW registrado el botón
 *  "actualizar" sería un botón muerto (B9) y la UI debe dar feedback. */
export function canApplyUpdate(): boolean {
  return swRegistration !== null;
}

/** Espera a que un SW llegue a uno de `states` (o a `ms`). Devuelve si llegó. */
function waitForState(sw: ServiceWorker, states: ServiceWorkerState[], ms: number): Promise<boolean> {
  if (states.includes(sw.state)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(states.includes(sw.state)), ms);
    sw.addEventListener('statechange', () => {
      if (states.includes(sw.state) || sw.state === 'redundant') {
        window.clearTimeout(timer);
        resolve(states.includes(sw.state));
      }
    });
  });
}

let inFlight: Promise<void> | null = null;

/**
 * Activa el SW nuevo y recarga la página con la versión fresca.
 *
 * Bug de campo (dic-2026, Safari Mac y Android): el toque "no hacía nada". El
 * camino anterior (updateSW de vite-plugin-pwa) solo mandaba SKIP_WAITING y
 * dependía de que workbox-window emitiera `controlling` para recargar; si el
 * SW nuevo ya no estaba "waiting" o ese evento no llegaba, no pasaba nada y
 * tampoco había error que mostrar. Ahora:
 *  - una sola actualización en curso (toques repetidos reciben la misma);
 *  - SW instalándose → espera a 'installed' (≤ 30 s);
 *  - SW esperando → SKIP_WAITING y recarga SOLO cuando el nuevo tomó el
 *    control (controllerchange) o quedó 'activated' (≤ 10 s); si no, falla
 *    con feedback — nunca una recarga a ciegas que vuelva a la versión vieja;
 *  - sin SW esperando pero con uno activo distinto del que controla la página
 *    → recargar trae la versión nueva;
 *  - cualquier otro caso → falla con feedback ("cierra y reabre la app").
 * Toda falla rechaza la promesa para que la UI lo muestre (B9).
 */
export function applyUpdate(): Promise<void> {
  if (reloadStalled) {
    // Toque explícito tras una recarga que no terminó: recargar directo.
    diag('sw-reload-reintento');
    reloadStalled = false;
    applying = true;
    notify();
    window.location.reload();
    armStallWatch(); // si también se atasca, se vuelve a ofrecer reintentar
    return Promise.resolve();
  }
  if (inFlight) return inFlight;
  applyFailed = false; // reintento: se limpia la falla anterior
  inFlight = doApply().catch((err) => {
    diag('sw-apply-failed', err instanceof Error ? err.message : String(err));
    applyFailed = true;
    applying = false;
    inFlight = null;
    notify();
    throw err;
  });
  applying = true;
  notify();
  return inFlight;
}

async function doApply(): Promise<void> {
  const reg = swRegistration;
  if (!reg) throw new Error('sin-registro');
  diag('sw-apply', {
    waiting: !!reg.waiting,
    installing: !!reg.installing,
    controller: !!navigator.serviceWorker.controller,
  });
  if (!reg.waiting && reg.installing) {
    const ok = await waitForState(reg.installing, ['installed', 'activating', 'activated'], INSTALL_WAIT_MS);
    if (!ok && !reg.waiting) throw new Error('instalacion-no-termino');
  }
  let waiting = reg.waiting;
  if (!waiting) {
    // El nuevo ya está activo (se activó solo al cerrarse la app u otra
    // ventana lo activó) pero esta página corre con el anterior: recargar.
    const active = reg.active;
    if (controllerChanged || (active && navigator.serviceWorker.controller !== active)) {
      writeApplyMark();
      guardedReload('activo-sin-controlar');
      return;
    }
    // Nada nuevo a la vista (el SW que avisó quedó redundante): se busca de
    // nuevo en vez de recargar a ciegas a la misma versión. Un fallo de esa
    // búsqueda NO se traga: detrás de Access una sesión vencida devuelve 302
    // (→ aviso de sesión expirada) y sin red no se puede saber nada (→ falla).
    if (swScriptUrl) {
      let resp: Response | null = null;
      try {
        resp = await withTimeout(
          fetch(swScriptUrl, { cache: 'no-store', redirect: 'manual' }),
          NETWORK_WAIT_MS,
          'sin-red',
        );
      } catch {
        throw new Error('sin-red');
      }
      if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
        sessionExpired = true;
        notify();
        throw new Error('sesion-expirada');
      }
    }
    try {
      await withTimeout(reg.update(), NETWORK_WAIT_MS, 'update-fallo');
    } catch {
      throw new Error('update-fallo');
    }
    if (reg.installing) {
      const ok = await waitForState(reg.installing, ['installed', 'activating', 'activated'], INSTALL_WAIT_MS);
      if (!ok && !reg.waiting) throw new Error('instalacion-no-termino');
    }
    waiting = reg.waiting;
    // El nuevo pudo instalarse y activarse directo (sin clientes que lo
    // retengan): activo distinto del que controla la página = hay que recargar.
    if (!waiting && (controllerChanged || (reg.active && navigator.serviceWorker.controller !== reg.active))) {
      writeApplyMark();
      guardedReload('activo-sin-controlar');
      return;
    }
    if (!waiting) {
      diag('sw-apply-nada-nuevo');
      needRefresh = false;
      applying = false;
      inFlight = null;
      notify();
      return;
    }
  }
  const took = await new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => resolve(false), ACTIVATE_WAIT_MS);
    const ok = () => {
      window.clearTimeout(timer);
      resolve(true);
    };
    navigator.serviceWorker.addEventListener('controllerchange', ok, { once: true });
    waiting.addEventListener('statechange', () => {
      if (waiting.state === 'activated') ok();
    });
    // Marca ANTES de activar: la recarga puede venir de workbox-window
    // (onNeedReload) antes de que esta función retome.
    writeApplyMark();
    waiting!.postMessage({ type: 'SKIP_WAITING' });
  });
  if (!took) throw new Error('no-tomo-control');
  guardedReload('controllerchange');
}
