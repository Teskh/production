import clsx from 'clsx';
import { BellOff, BellRing, Wifi, WifiOff, Cpu } from 'lucide-react';
import type { LightColor, StationLightStatus } from './api';

const LAMPS: { color: LightColor; on: string; off: string; label: string }[] = [
  { color: 'ROJO', on: 'bg-red-500 shadow-[0_0_28px_8px_rgba(239,68,68,0.55)]', off: 'bg-red-950/60', label: 'Rojo' },
  {
    color: 'AMARILLO',
    on: 'bg-amber-400 shadow-[0_0_28px_8px_rgba(251,191,36,0.55)]',
    off: 'bg-amber-950/60',
    label: 'Amarillo',
  },
  {
    color: 'VERDE',
    on: 'bg-emerald-500 shadow-[0_0_28px_8px_rgba(16,185,129,0.5)]',
    off: 'bg-emerald-950/60',
    label: 'Verde',
  },
];

/** Shows only the colour the board confirmed. Unknown/stale state renders all lamps dim. */
export function TrafficLight({ status, size = 'lg' }: { status: StationLightStatus | null; size?: 'lg' | 'sm' }) {
  const confirmed = status?.ready ? status.color : null;
  const lamp = size === 'lg' ? 'h-20 w-20' : 'h-10 w-10';
  return (
    <div className="flex flex-col items-center gap-3">
      <div
        className={clsx(
          'flex flex-col items-center rounded-[2rem] bg-slate-900 ring-4 ring-slate-700',
          size === 'lg' ? 'gap-4 p-5' : 'gap-2 p-3',
        )}
        role="img"
        aria-label={confirmed ? `Baliza en ${confirmed.toLowerCase()} (confirmado)` : 'Estado de la baliza sin confirmar'}
      >
        {LAMPS.map((item) => (
          <span
            key={item.color}
            title={item.label}
            className={clsx('rounded-full transition-all duration-300', lamp, confirmed === item.color ? item.on : item.off)}
          />
        ))}
      </div>
      {size === 'lg' && (
        <span
          className={clsx(
            'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold',
            status?.siren_on ? 'bg-red-100 text-red-800' : 'bg-slate-100 text-slate-600',
          )}
        >
          {status?.siren_on ? <BellRing size={14} className="animate-pulse" /> : <BellOff size={14} />}
          {status?.siren_on == null ? 'Sirena: sin dato' : status.siren_on ? 'Sirena sonando' : 'Sirena apagada'}
        </span>
      )}
    </div>
  );
}

export function ConnectionChip({ status }: { status: StationLightStatus | null }) {
  if (!status) return <span className="text-sm text-slate-500">Cargando…</span>;
  if (!status.enabled) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-200 px-3 py-1 text-sm font-medium text-slate-700">
        <WifiOff size={14} /> Desactivada
      </span>
    );
  }
  const [tone, label] = status.ready
    ? ['bg-emerald-100 text-emerald-800', 'ESP32 listo']
    : status.connected
      ? ['bg-amber-100 text-amber-800', 'Conectado, sin confirmar estado']
      : ['bg-red-100 text-red-800', 'Sin conexión'];
  return (
    <span className={clsx('inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium', tone)}>
      {status.simulated ? <Cpu size={14} /> : status.connected ? <Wifi size={14} /> : <WifiOff size={14} />}
      {label}
      <span className="font-normal opacity-75">· {status.description}</span>
      {status.simulated && <span className="rounded bg-white/70 px-1.5 text-xs font-bold uppercase">Simulador</span>}
    </span>
  );
}

export function NoticeBanner({ notice }: { notice: StationLightStatus['notice'] | null | undefined }) {
  if (!notice) return null;
  const tone =
    notice.level === 'error'
      ? 'border-red-200 bg-red-50 text-red-800'
      : notice.level === 'warning'
        ? 'border-amber-200 bg-amber-50 text-amber-900'
        : 'border-sky-200 bg-sky-50 text-sky-900';
  return (
    <p role="status" className={clsx('rounded-lg border px-4 py-2 text-sm', tone)}>
      {notice.message}
    </p>
  );
}

export function DisabledNotice({ status }: { status: StationLightStatus }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-700">
      <p className="font-semibold">La baliza no está activada en este servidor.</p>
      <p className="mt-1">{status.disabled_reason}</p>
      <pre className="mt-3 overflow-x-auto rounded bg-slate-900 p-3 text-xs text-slate-100">
        {'# backend/.env\nSTATION_LIGHT_TRANSPORT=fake      # simulador, sin hardware\n# STATION_LIGHT_TRANSPORT=serial\n# STATION_LIGHT_SERIAL_PORT=COM5'}
      </pre>
    </div>
  );
}
