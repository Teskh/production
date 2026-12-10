import { useCallback, useEffect, useRef, useState } from 'react';
import { lightRequest, type StationLightStatus } from './api';

/** Polls the backend status. The backend owns the port; the browser only observes it. */
export function useStationLightStatus(intervalMs = 1000) {
  const [status, setStatus] = useState<StationLightStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await lightRequest<StationLightStatus>('/status');
      if (alive.current) {
        setStatus(next);
        setError(null);
      }
    } catch (reason) {
      if (alive.current) setError(reason instanceof Error ? reason.message : 'Sin respuesta del servidor.');
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    const first = window.setTimeout(() => void refresh(), 0);
    const timer = window.setInterval(() => void refresh(), intervalMs);
    return () => {
      alive.current = false;
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [intervalMs, refresh]);

  return { status, setStatus, error, refresh };
}
