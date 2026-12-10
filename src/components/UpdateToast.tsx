import { useState } from 'react';
import { useSyncExternalStore } from 'react';
import {
  subscribeSwUpdate,
  hasUpdate,
  applyUpdate,
  canApplyUpdate,
  sessionNeedsLogin,
  isApplyingUpdate,
  updateFailed,
  reloadIsStalled,
} from '../lib/sw-update';
import { IconClose, IconUp } from './icons';

/**
 * Aviso flotante "hay versión nueva". Aparece cuando el service worker detecta
 * un deploy nuevo; un toque lo activa y recarga — adiós al ritual de cerrar y
 * abrir la app dos veces para recibir actualizaciones.
 *
 * B9: además del botón de actualizar, tiene botón de cerrar (descarta el toast
 * SOLO esta sesión — el descarte es estado local, no se persiste: al recargar o
 * reabrir la app, el próximo registro del SW vuelve a mostrarlo). Y si no hay
 * actualizador o la activación falla, muestra feedback en vez de un botón muerto.
 */
export function UpdateToast() {
  const show = useSyncExternalStore(subscribeSwUpdate, hasUpdate);
  const expired = useSyncExternalStore(subscribeSwUpdate, sessionNeedsLogin);
  const [dismissed, setDismissed] = useState(false);
  const [expiredDismissed, setExpiredDismissed] = useState(false);
  // Sin service worker registrado (botón muerto, B9): falla local inmediata.
  const [noUpdater, setNoUpdater] = useState(false);
  // Ocupado / falla viven en el store: sobreviven al re-render y la falla
  // detectada TRAS recargar (misma versión) también llega aquí.
  const busy = useSyncExternalStore(subscribeSwUpdate, isApplyingUpdate);
  const failed = useSyncExternalStore(subscribeSwUpdate, updateFailed) || noUpdater;
  const stalled = useSyncExternalStore(subscribeSwUpdate, reloadIsStalled);

  // Sesión de Access expirada (detectada por el chequeo de sw.js): sin
  // re-entrar no llegan ni updates ni API. Recargar navega → Access intercepta
  // → login → de vuelta con sesión fresca. El aviso de versión nueva tiene
  // prioridad si ambos aplican (aplicar el update también recarga).
  // Sesión vencida gana también sobre un aviso de versión que falló: sin
  // re-entrar a Access no hay forma de actualizar.
  if ((!show || dismissed || failed) && expired && !expiredDismissed) {
    return (
      <div className="update-toast" role="status">
        <button
          type="button"
          className="update-toast-action"
          onClick={() => window.location.reload()}
        >
          <IconUp /> Tu sesión expiró — toca para volver a entrar
        </button>
        <button
          type="button"
          className="update-toast-close"
          onClick={() => setExpiredDismissed(true)}
          aria-label="Descartar aviso de sesión expirada"
          title="Descartar (reaparece al reabrir la app)"
        >
          <IconClose />
        </button>
      </div>
    );
  }

  if (!show || dismissed) return null;

  const handleApply = async () => {
    // Sin actualizador real → botón muerto: da feedback en lugar de no hacer nada.
    if (!canApplyUpdate()) {
      setNoUpdater(true);
      return;
    }
    // Camino feliz: activa el SW nuevo y recarga. Toques repetidos reciben la
    // misma operación en curso. Si falla, el store marca la falla y el aviso
    // la muestra (tocar de nuevo reintenta).
    await applyUpdate().catch(() => undefined);
  };

  return (
    <div className="update-toast" role="status">
      <button
        type="button"
        className="update-toast-action"
        onClick={handleApply}
        disabled={busy || noUpdater}
        aria-busy={busy}
      >
        <IconUp />{' '}
        {busy
          ? 'Actualizando…'
          : stalled
            ? 'La recarga no terminó — toca para reintentar'
            : noUpdater
            ? 'No se pudo actualizar — cierra y reabre la app'
            : failed
              ? 'No se pudo actualizar — toca para reintentar o cierra y reabre la app'
              : 'Versión nueva disponible — toca para actualizar'}
      </button>
      <button
        type="button"
        className="update-toast-close"
        onClick={() => setDismissed(true)}
        aria-label="Descartar aviso de actualización"
        title="Descartar (reaparece al reabrir la app)"
      >
        <IconClose />
      </button>
    </div>
  );
}
