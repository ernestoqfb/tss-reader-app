import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  subscribeSwUpdate,
  hasUpdate,
  applyUpdate,
  canApplyUpdate,
  sessionNeedsLogin,
  isApplyingUpdate,
  updateFailed,
  reloadRequestedAtMs,
  retryReload,
  RELOAD_STALL_MS,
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
  // Recarga pedida (por el toque o por workbox al tomar control el SW nuevo).
  // El valor cambia en cada reintento y sirve de identidad del plazo.
  const reloadAt = useSyncExternalStore(subscribeSwUpdate, reloadRequestedAtMs);
  // Descartado = se cerró el aviso en ESTE estado de recarga: una recarga
  // pedida después (o un reintento) lo vuelve a mostrar.
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const dismissed = dismissedAt === reloadAt;
  // La recarga pedida en `reloadAt` no ocurrió en RELOAD_STALL_MS: se ofrece
  // reintentar. Sin vigilante: si el timer se retrasa (página oculta), la
  // oferta solo llega más tarde.
  const [stalledAt, setStalledAt] = useState(0);
  const stalled = reloadAt !== 0 && stalledAt === reloadAt;
  useEffect(() => {
    if (!reloadAt) return;
    const t = window.setTimeout(() => setStalledAt(reloadAt), RELOAD_STALL_MS);
    return () => window.clearTimeout(t);
  }, [reloadAt]);
  const [expiredDismissed, setExpiredDismissed] = useState(false);
  // Sin service worker registrado (botón muerto, B9): falla local inmediata.
  const [noUpdater, setNoUpdater] = useState(false);
  // Ocupado / falla viven en el store: sobreviven al re-render y la falla
  // detectada TRAS recargar (misma versión) también llega aquí.
  const busy = useSyncExternalStore(subscribeSwUpdate, isApplyingUpdate);
  const failed = useSyncExternalStore(subscribeSwUpdate, updateFailed) || noUpdater;

  // Sesión de Access expirada (detectada por el chequeo de sw.js): sin
  // re-entrar no llegan ni updates ni API. Recargar navega → Access intercepta
  // → login → de vuelta con sesión fresca. El aviso de versión nueva tiene
  // prioridad si ambos aplican (aplicar el update también recarga).
  // Sesión vencida gana también sobre un aviso de versión que falló: sin
  // re-entrar a Access no hay forma de actualizar.
  const visible = (show || reloadAt !== 0) && !dismissed;
  if ((!visible || failed) && expired && !expiredDismissed) {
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

  if (!visible) return null;

  const handleApply = async () => {
    // Recarga pedida que no terminó: este toque recarga directo.
    if (stalled) {
      retryReload();
      return;
    }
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
        disabled={!stalled && (busy || noUpdater)}
        aria-busy={busy && !stalled}
      >
        <IconUp />{' '}
        {stalled
          ? 'La recarga no terminó — toca para reintentar'
          : busy
            ? 'Actualizando…'
            : noUpdater
            ? 'No se pudo actualizar — cierra y reabre la app'
            : failed
              ? 'No se pudo actualizar — toca para reintentar o cierra y reabre la app'
              : 'Versión nueva disponible — toca para actualizar'}
      </button>
      <button
        type="button"
        className="update-toast-close"
        onClick={() => setDismissedAt(reloadAt)}
        aria-label="Descartar aviso de actualización"
        title="Descartar (reaparece al reabrir la app)"
      >
        <IconClose />
      </button>
    </div>
  );
}
