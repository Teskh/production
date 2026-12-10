const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';

export type LightColor = 'ROJO' | 'AMARILLO' | 'VERDE';

export type StationLightStatus = {
  enabled: boolean;
  disabled_reason: string | null;
  transport: 'fake' | 'serial' | 'tcp' | null;
  description: string | null;
  simulated: boolean;
  auto_connect: boolean;
  connected: boolean;
  ready: boolean;
  connected_since: string | null;
  last_error: string | null;
  color: LightColor | null;
  cycle: number | null;
  siren_on: boolean | null;
  outputs: { red: number; yellow: number; green: number; siren: number } | null;
  firmware: string | null;
  last_report_at: string | null;
  last_report_age_seconds: number | null;
  pending_command: string | null;
  notice: { message: string; level: 'info' | 'warning' | 'error'; at: string } | null;
  station_label: string | null;
  active_incident_id: number | null;
  green_blocked_reason: string | null;
};

export type CommandResult = {
  ok: boolean;
  outcome: string;
  message: string;
  command: string | null;
  color: LightColor | null;
  cycle: number | null;
  replies: string[];
  status: StationLightStatus | null;
};

export type SequenceResult = {
  ok: boolean;
  steps: { step: string; result: CommandResult }[];
};

export type Incident = {
  id: number;
  station_id: number | null;
  station_label: string;
  event_type: 'stop' | 'warning';
  light_color: LightColor;
  reason: string | null;
  criticality: Criticality | null;
  observations: string | null;
  reason_saved_at: string | null;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number | null;
  status: 'active' | 'resolved';
  simulated: boolean;
  needs_reason: boolean;
};

export type IncidentList = {
  incidents: Incident[];
  summary: { stops: number; stop_minutes: number; warnings: number; active: number; pending_reason: number };
};

export type Criticality = 'low' | 'medium' | 'high' | 'critical';

export type Options = { reasons: string[]; criticalities: Criticality[] };

export type LogEntry = { at: string; direction: 'tx' | 'rx' | 'info'; line: string };

export type SerialPort = { device: string; description: string; likely_esp32: boolean };

export const CRITICALITY_LABELS: Record<Criticality, string> = {
  low: 'Baja',
  medium: 'Media',
  high: 'Alta',
  critical: 'Crítica',
};

export const EVENT_LABELS: Record<Incident['event_type'], string> = {
  stop: 'Detención',
  warning: 'Advertencia',
};

export const COLOR_LABELS: Record<LightColor, string> = {
  ROJO: 'Rojo',
  AMARILLO: 'Amarillo',
  VERDE: 'Verde',
};

export async function lightRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API_BASE_URL}/api/station-light${path}`, {
    ...options,
    headers,
    credentials: 'include',
  });
  if (!response.ok) {
    let message = `Solicitud fallida (${response.status})`;
    try {
      const payload = (await response.json()) as { detail?: unknown };
      if (typeof payload.detail === 'string') message = payload.detail;
    } catch {
      /* keep the generic message */
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

export const postCommand = (path: string) => lightRequest<CommandResult>(path, { method: 'POST' });

export function formatDuration(seconds: number | null): string {
  if (seconds == null) return '—';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h} h ${m} min` : m ? `${m} min ${s} s` : `${s} s`;
}

export function formatDateTime(value: string | null): string {
  if (!value) return '—';
  // The backend stores naive UTC; mark it as UTC so the browser shows local time.
  const date = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : `${value}Z`);
  return date.toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'medium' });
}
