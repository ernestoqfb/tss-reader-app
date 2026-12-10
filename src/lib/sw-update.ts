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
const listeners = new Set<Listener>();
let updateFn: ((reloadPage?: boolean) => Promise<void>) | null = null;

// Chequeo ACTIVO de updates (auditoría 2026-08-20): en modo 'prompt' sin esto,
// el update check solo corría en el registro inicial — una PWA instalada podía
// quedarse en una versión vieja indefinidamente sin mostrar nunca el toast.
const SW_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1h

export function initSwUpdate(): void {
  if (updateFn) return; // idempotente
  try {
    updateFn = registerSW({
      onNeedRefresh() {
        diag('sw-need-refresh');
        needRefresh = true;
        listeners.forEach((l) => l());
      },
      onRegisteredSW(swUrl, registration) {
        if (!registration) return;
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
              listeners.forEach((l) => l());
            }
            await registration.update().catch(() => {
              /* update check fallido: reintenta el próximo ciclo */
            });
          } else if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
            if (!sessionExpired) {
              sessionExpired = true;
              listeners.forEach((l) => l());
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

/** La sesión de Cloudflare Access expiró (el chequeo de sw.js recibe 302 al
 *  login): la PWA no puede ni actualizar ni hablar con la API hasta re-entrar.
 *  La UI debe ofrecer recargar — la navegación pasa por el login de Access. */
export function sessionNeedsLogin(): boolean {
  return sessionExpired;
}

/** ¿Hay un actualizador real disponible? Sin service workers el botón
 *  "actualizar" sería un botón muerto (B9) y la UI debe dar feedback. */
export function canApplyUpdate(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
}

/** Red de seguridad: si el SW nuevo no toma el control en este tiempo, se
 *  recarga igual (la recarga ya trae lo que el SW nuevo tenga activo). */
const APPLY_RELOAD_FALLBACK_MS = 4000;

/**
 * Activa el SW nuevo y recarga la página con la versión fresca.
 *
 * Bug de campo (dic-2026, Safari Mac y Android): el toque "no hacía nada". El
 * camino anterior (updateSW de vite-plugin-pwa) solo mandaba SKIP_WAITING y
 * dependía de que workbox-window emitiera `controlling` para recargar; si el
 * SW nuevo ya no estaba "waiting" (se activó solo al cerrarse la app, u otra
 * ventana lo activó) o ese evento no llegaba, no pasaba nada y tampoco había
 * error que mostrar. Ahora se maneja directo con la API del navegador:
 *  - hay SW esperando → SKIP_WAITING y recarga al tomar el control (o al
 *    quedar `activated`), con recarga de respaldo a los 4 s;
 *  - no hay SW esperando → recargar basta (el nuevo ya está activo).
 *
 * Nota de posición (B9): la recarga preserva la posición a granularidad de
 * PÁRRAFO (y chunk, vía la biblioteca persistida).
 */
export async function applyUpdate(): Promise<void> {
  if (!canApplyUpdate()) throw new Error('No hay service worker disponible');
  const reg = await navigator.serviceWorker.getRegistration();
  let waiting = reg?.waiting ?? null;
  // Todavía instalándose: esperar a que quede 'installed' (≤ 4 s) antes de
  // activarlo; recargar a medias dejaría el SW viejo y el aviso volvería.
  if (!waiting && reg?.installing) {
    const inst = reg.installing;
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      inst.addEventListener('statechange', () => {
        if (inst.state === 'installed' || inst.state === 'activated' || inst.state === 'redundant') done();
      });
      window.setTimeout(done, APPLY_RELOAD_FALLBACK_MS);
    });
    waiting = reg.waiting ?? null;
  }
  diag('sw-apply', {
    waiting: !!waiting,
    installing: !!reg?.installing,
    controller: !!navigator.serviceWorker.controller,
  });
  let reloading = false;
  const reload = (why: string) => {
    if (reloading) return;
    reloading = true;
    diag('sw-apply-reload', why);
    window.location.reload();
  };
  if (!waiting) {
    reload('sin-waiting');
    return;
  }
  navigator.serviceWorker.addEventListener('controllerchange', () => reload('controllerchange'), { once: true });
  waiting.addEventListener('statechange', () => {
    if (waiting.state === 'activated') reload('activated');
  });
  waiting.postMessage({ type: 'SKIP_WAITING' });
  window.setTimeout(() => reload('timeout'), APPLY_RELOAD_FALLBACK_MS);
}
