import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import clsx from 'clsx';
import { AlertTriangle, ArrowLeft, Plug, PlugZap, RefreshCw } from 'lucide-react';
import { useAdminHeader } from '../../../layouts/AdminLayoutContext';
import {
  lightRequest,
  postCommand,
  type CommandResult,
  type LightColor,
  type LogEntry,
  type SequenceResult,
  type SerialPort,
  type StationLightStatus,
} from './stationLight/api';
import { ConnectionChip, DisabledNotice, TrafficLight } from './stationLight/components';
import { useStationLightStatus } from './stationLight/useStationLightStatus';

type TestButton = {
  key: string;
  label: string;
  sends: string;
  path: string;
  className: string;
  note: string;
};

const TESTS: TestButton[] = [
  {
    key: 'status',
    label: 'Leer estado',
    sends: 'ESTADO?',
    path: '/diagnostics/query-status',
    className: 'bg-slate-800 text-white hover:bg-slate-900',
    note: 'Lee color, ciclo, sirena y niveles GPIO.',
  },
  {
    key: 'red',
    label: 'Encender ROJO',
    sends: 'SET:ROJO',
    path: '/diagnostics/red',
    className: 'bg-red-600 text-white hover:bg-red-700',
    note: 'También activa la sirena (IO5).',
  },
  {
    key: 'yellow',
    label: 'Encender AMARILLO',
    sends: 'SET:AMARILLO',
    path: '/diagnostics/yellow',
    className: 'bg-amber-400 text-amber-950 hover:bg-amber-500',
    note: 'En rojo el firmware lo rechaza (BLOQUEADO:AMARILLO) y solo silencia.',
  },
  {
    key: 'green',
    label: 'Encender VERDE (autorizar)',
    sends: 'ESTADO? → AUTORIZAR:VERDE:<ciclo>',
    path: '/diagnostics/authorize-green',
    className: 'bg-emerald-600 text-white hover:bg-emerald-700',
    note: 'Lee el ciclo y lo autoriza. Marca la incidencia activa como «Prueba de diagnóstico».',
  },
  {
    key: 'request-green',
    label: 'Solo solicitar verde',
    sends: 'SET:VERDE',
    path: '/diagnostics/request-green',
    className: 'border border-emerald-600 text-emerald-800 hover:bg-emerald-50',
    note: 'El firmware responde SOLICITUD:VERDE y NO cambia la luz. Sirve para comprobarlo.',
  },
  {
    key: 'silence',
    label: 'Silenciar sirena',
    sends: 'SILENCIAR:SIRENA',
    path: '/diagnostics/silence-siren',
    className: 'border border-slate-400 text-slate-800 hover:bg-slate-50',
    note: 'Apaga IO5 sin cambiar color ni ciclo.',
  },
];

function Level({ label, pin, value }: { label: string; pin: string; value: number | undefined }) {
  return (
    <div className="flex items-center justify-between rounded-lg border px-3 py-2 text-sm">
      <span>
        {label} <span className="text-xs text-slate-500">({pin})</span>
      </span>
      <span
        className={clsx(
          'rounded px-2 py-0.5 font-mono text-xs font-bold',
          value === 1 ? 'bg-slate-900 text-white' : value === 0 ? 'bg-slate-100 text-slate-600' : 'text-slate-400',
        )}
      >
        {value === undefined ? '—' : value === 1 ? 'HIGH 1' : 'LOW 0'}
      </span>
    </div>
  );
}

function ResultCard({ title, result }: { title: string; result: CommandResult }) {
  return (
    <div className={clsx('rounded-lg border p-3 text-sm', result.ok ? 'border-emerald-200 bg-emerald-50' : 'border-red-200 bg-red-50')}>
      <p className="font-semibold">
        {result.ok ? '✔' : '✖'} {title}{' '}
        <span className="font-mono text-xs font-normal text-slate-600">[{result.outcome}]</span>
      </p>
      <p className="mt-0.5">{result.message}</p>
      {result.command && <p className="mt-1 font-mono text-xs text-slate-600">→ {result.command}</p>}
      {result.replies.length > 0 && (
        <p className="mt-0.5 break-all font-mono text-xs text-slate-600">← {result.replies.join(' | ')}</p>
      )}
    </div>
  );
}

export default function StationLightDiagnostics() {
  const { setHeader } = useAdminHeader();
  const { status, setStatus, error, refresh } = useStationLightStatus(1000);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [ports, setPorts] = useState<SerialPort[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<{ title: string; result: CommandResult }[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => setHeader({ title: 'Diagnóstico de baliza', kicker: 'Baliza de estación / Pruebas' }), [setHeader]);

  const loadLog = useCallback(async () => {
    try {
      setLog(await lightRequest<LogEntry[]>('/diagnostics/log?limit=150'));
    } catch {
      /* disabled or offline: status card explains */
    }
  }, []);

  useEffect(() => {
    if (!status?.enabled) return;
    void loadLog();
    const timer = window.setInterval(() => void loadLog(), 1000);
    return () => window.clearInterval(timer);
  }, [status?.enabled, loadLog]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [log.length]);

  const act = async <T,>(key: string, request: () => Promise<T>, onDone: (value: T) => void) => {
    setBusy(key);
    setProblem(null);
    try {
      onDone(await request());
    } catch (reason) {
      setProblem(reason instanceof Error ? reason.message : 'Error de comunicación con el servidor.');
    } finally {
      setBusy(null);
      void refresh();
      void loadLog();
    }
  };

  const runTest = (test: TestButton) =>
    act(test.key, () => postCommand(test.path), (result) => {
      if (result.status) setStatus(result.status);
      setResults([{ title: test.label, result }]);
    });

  const runSequence = () =>
    act(
      'sequence',
      () => lightRequest<SequenceResult>(`/diagnostics/sequence?dwell_seconds=${status?.simulated ? 0.5 : 2}`, { method: 'POST' }),
      (sequence) => setResults(sequence.steps.map((step) => ({ title: `Secuencia: ${step.step}`, result: step.result }))),
    );

  const lifecycle = (path: string) =>
    act(path, () => lightRequest<StationLightStatus>(path, { method: 'POST' }), setStatus);

  const simulator = (path: string, title: string) =>
    act(path, () => lightRequest<StationLightStatus>(path, { method: 'POST' }), (next) => {
      setStatus(next);
      setResults([
        {
          title,
          result: { ok: true, outcome: 'simulated', message: next.notice?.message ?? 'Evento simulado enviado.', command: null, color: next.color, cycle: next.cycle, replies: [], status: next },
        },
      ]);
    });

  if (!status) return <div className="p-6 text-slate-500">{error ?? 'Cargando…'}</div>;

  const outputs = status.outputs ?? undefined;
  const canSend = status.connected && busy === null;

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      <Link to="/admin/station-light" className="inline-flex items-center gap-1 text-sm font-medium text-slate-600 hover:text-slate-900">
        <ArrowLeft size={16} /> Volver a la baliza
      </Link>

      <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4 text-amber-950">
        <p className="flex items-center gap-2 text-lg font-bold">
          <AlertTriangle size={20} /> MODO PRUEBA — botones de diagnóstico
        </p>
        <ul className="mt-2 list-disc space-y-0.5 pl-6 text-sm">
          <li>Estos botones envían órdenes reales al ESP32 conectado y saltan el formulario de motivo.</li>
          <li>
            Primeras pruebas con la parte de <strong>220 V desconectada</strong>: comprobar solo los LED de los relés
            (IN1 rojo IO23, IN2 amarillo IO19, IN3 verde IO18, IN4 sirena IO5).
          </li>
          <li>
            «Confirmado» significa que el firmware aplicó la salida. No hay sensor: no prueba que la lámpara encendió.
          </li>
          <li>Cierra el Monitor Serie de Arduino y el dashboard del prototipo: el puerto COM admite un solo programa.</li>
        </ul>
      </div>

      {!status.enabled ? (
        <DisabledNotice status={status} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-white p-4">
            <ConnectionChip status={status} />
            <span className="text-xs text-slate-500">
              Último reporte: {status.last_report_age_seconds == null ? '—' : `hace ${status.last_report_age_seconds} s`}
            </span>
            <div className="ml-auto flex gap-2">
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void lifecycle('/connect')}
                className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium hover:bg-slate-50 disabled:opacity-50"
              >
                <PlugZap size={15} /> Conectar
              </button>
              <button
                type="button"
                disabled={busy !== null || !status.connected}
                onClick={() => void lifecycle('/disconnect')}
                className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium hover:bg-slate-50 disabled:opacity-50"
              >
                <Plug size={15} /> Desconectar
              </button>
            </div>
            {status.last_error && <p className="w-full text-sm text-red-700">{status.last_error}</p>}
          </div>

          <div className="grid gap-5 lg:grid-cols-[auto_1fr]">
            <div className="space-y-4 rounded-xl border bg-white p-5">
              <TrafficLight status={status} />
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                <dt className="text-slate-500">Color</dt>
                <dd className="font-semibold">{status.color ?? '—'}</dd>
                <dt className="text-slate-500">Ciclo</dt>
                <dd className="font-mono">{status.cycle ?? '—'}</dd>
                <dt className="text-slate-500">Sirena</dt>
                <dd>{status.siren_on == null ? '—' : status.siren_on ? 'ON' : 'OFF'}</dd>
                <dt className="text-slate-500">Firmware</dt>
                <dd className="break-all font-mono text-xs">{status.firmware ?? '—'}</dd>
              </dl>
              <div className="space-y-1.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Salidas ordenadas (SALIDAS:)</p>
                <Level label="Rojo" pin="IO23" value={outputs?.red} />
                <Level label="Amarillo" pin="IO19" value={outputs?.yellow} />
                <Level label="Verde" pin="IO18" value={outputs?.green} />
                <Level label="Sirena" pin="IO5" value={outputs?.siren} />
                <p className="text-xs text-slate-500">Niveles GPIO leídos por el firmware, no medición del relé.</p>
              </div>
            </div>

            <div className="space-y-4">
              <div className="rounded-xl border bg-white p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="font-semibold">Botones de prueba</h2>
                  <button
                    type="button"
                    disabled={!status.ready || busy !== null}
                    onClick={() => void runSequence()}
                    className="rounded-full bg-indigo-600 px-4 py-1.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
                  >
                    {busy === 'sequence' ? 'Ejecutando secuencia…' : 'Secuencia rojo → verde → amarillo → verde'}
                  </button>
                </div>
                <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  {TESTS.map((test) => (
                    <div key={test.key} className="flex flex-col">
                      <button
                        type="button"
                        disabled={!canSend}
                        onClick={() => void runTest(test)}
                        className={clsx(
                          'rounded-lg px-3 py-3 font-semibold transition disabled:cursor-not-allowed disabled:opacity-40',
                          test.className,
                        )}
                      >
                        {busy === test.key ? 'Esperando…' : test.label}
                      </button>
                      <p className="mt-1 font-mono text-[11px] text-slate-500">{test.sends}</p>
                      <p className="text-xs text-slate-600">{test.note}</p>
                    </div>
                  ))}
                </div>
                {problem && <p className="mt-3 text-sm text-red-700">{problem}</p>}
                {results.length > 0 && (
                  <div className="mt-4 space-y-2">
                    {results.map((item, index) => (
                      <ResultCard key={index} title={item.title} result={item.result} />
                    ))}
                  </div>
                )}
              </div>

              {status.simulated && (
                <div className="rounded-xl border border-dashed border-indigo-300 bg-indigo-50 p-5">
                  <h2 className="font-semibold text-indigo-950">Simulador: botonera física</h2>
                  <p className="text-xs text-indigo-900">
                    Emula las pulsaciones de IO27 / IO16 / IO17 y el reinicio de la placa. Solo existe con STATION_LIGHT_TRANSPORT=fake.
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {(['ROJO', 'AMARILLO', 'VERDE'] as LightColor[]).map((color) => (
                      <button
                        key={color}
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void simulator(`/diagnostics/simulator/button/${color}`, `Botón físico ${color}`)}
                        className="rounded-full border border-indigo-300 bg-white px-3 py-1.5 text-sm font-medium hover:bg-indigo-100 disabled:opacity-50"
                      >
                        Pulsar {color.toLowerCase()}
                      </button>
                    ))}
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void simulator('/diagnostics/simulator/reboot', 'Reinicio de la placa')}
                      className="inline-flex items-center gap-1 rounded-full border border-indigo-300 bg-white px-3 py-1.5 text-sm font-medium hover:bg-indigo-100 disabled:opacity-50"
                    >
                      <RefreshCw size={14} /> Reiniciar placa
                    </button>
                  </div>
                </div>
              )}

              {status.transport === 'serial' && (
                <div className="rounded-xl border bg-white p-5 text-sm">
                  <div className="flex items-center justify-between">
                    <h2 className="font-semibold">Puertos serie del servidor</h2>
                    <button
                      type="button"
                      onClick={() => void act('ports', () => lightRequest<SerialPort[]>('/diagnostics/serial-ports'), setPorts)}
                      className="text-sm font-medium text-slate-600 underline"
                    >
                      Buscar
                    </button>
                  </div>
                  {ports && (
                    <ul className="mt-2 space-y-1 font-mono text-xs">
                      {ports.length === 0 && <li>No se detectaron puertos.</li>}
                      {ports.map((port) => (
                        <li key={port.device}>
                          {port.device} — {port.description} {port.likely_esp32 && <strong>(probable ESP32)</strong>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="rounded-xl border bg-slate-950 p-4 text-slate-100">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Registro del protocolo</p>
            <div ref={logRef} className="h-64 overflow-y-auto font-mono text-xs leading-5">
              {log.map((entry, index) => (
                <div key={`${entry.at}-${index}`}>
                  <span className="text-slate-500">
                    {new Date(entry.at).toLocaleTimeString('es-CL', { hour12: false })}.{entry.at.slice(20, 23)}
                  </span>{' '}
                  <span
                    className={clsx(
                      'inline-block w-6 font-bold',
                      entry.direction === 'tx' ? 'text-sky-400' : entry.direction === 'rx' ? 'text-emerald-400' : 'text-amber-300',
                    )}
                  >
                    {entry.direction === 'tx' ? '→' : entry.direction === 'rx' ? '←' : '•'}
                  </span>{' '}
                  {entry.line}
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
