import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import clsx from 'clsx';
import { BellOff, FlaskConical, Save } from 'lucide-react';
import { useAdminHeader } from '../../../layouts/AdminLayoutContext';
import {
  COLOR_LABELS,
  CRITICALITY_LABELS,
  EVENT_LABELS,
  formatDateTime,
  formatDuration,
  lightRequest,
  postCommand,
  type Criticality,
  type Incident,
  type IncidentList,
  type Options,
} from './stationLight/api';
import {
  ConnectionChip,
  DisabledNotice,
  NoticeBanner,
  TrafficLight,
} from './stationLight/components';
import { useStationLightStatus } from './stationLight/useStationLightStatus';

type Feedback = { ok: boolean; message: string } | null;

function ReasonForm({
  incident,
  options,
  onSaved,
}: {
  incident: Incident;
  options: Options;
  onSaved: () => void;
}) {
  const [reason, setReason] = useState(incident.reason ?? '');
  const [criticality, setCriticality] = useState<Criticality>(incident.criticality ?? 'high');
  const [notes, setNotes] = useState(incident.observations ?? '');
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!reason) return setFeedback({ ok: false, message: 'Selecciona el motivo de la incidencia.' });
    if (reason === 'Otro' && !notes.trim())
      return setFeedback({ ok: false, message: 'Describe el problema cuando el motivo sea «Otro».' });
    setSaving(true);
    try {
      await lightRequest<Incident>(`/incidents/${incident.id}/reason`, {
        method: 'PUT',
        body: JSON.stringify({ reason, criticality, observations: notes }),
      });
      setFeedback({ ok: true, message: 'Motivo guardado. Ya puedes volver a verde.' });
      onSaved();
    } catch (error) {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : 'No se pudo guardar.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className={clsx(
        'space-y-3 rounded-xl border-2 bg-white p-5',
        incident.needs_reason ? 'border-red-400' : 'border-slate-200',
      )}
    >
      <div>
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
          #{incident.id} · {EVENT_LABELS[incident.event_type]} · desde {formatDateTime(incident.started_at)}
        </p>
        {incident.needs_reason && (
          <p className="mt-1 font-semibold text-red-700">Motivo obligatorio antes de volver a verde.</p>
        )}
      </div>
      <label className="block text-sm font-medium">
        Motivo
        <select
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
        >
          <option value="">Selecciona…</option>
          {options.reasons.map((item) => (
            <option key={item}>{item}</option>
          ))}
          {reason && !options.reasons.includes(reason) && <option>{reason}</option>}
        </select>
      </label>
      <label className="block text-sm font-medium">
        Criticidad
        <select
          value={criticality}
          onChange={(event) => setCriticality(event.target.value as Criticality)}
          className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
        >
          {options.criticalities.map((item) => (
            <option key={item} value={item}>
              {CRITICALITY_LABELS[item]}
            </option>
          ))}
        </select>
      </label>
      <label className="block text-sm font-medium">
        Descripción del problema {reason === 'Otro' && <span className="text-red-600">(obligatoria)</span>}
        <textarea
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          rows={3}
          className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
        />
      </label>
      {feedback && (
        <p className={clsx('text-sm', feedback.ok ? 'text-emerald-700' : 'text-red-700')}>{feedback.message}</p>
      )}
      <button
        type="button"
        disabled={saving}
        onClick={() => void save()}
        className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 font-semibold text-white disabled:opacity-50"
      >
        <Save size={16} /> {saving ? 'Guardando…' : 'Guardar motivo'}
      </button>
    </div>
  );
}

export default function StationLight() {
  const { setHeader } = useAdminHeader();
  const { status, setStatus, error, refresh } = useStationLightStatus(1000);
  const [options, setOptions] = useState<Options | null>(null);
  const [list, setList] = useState<IncidentList | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  useEffect(() => setHeader({ title: 'Baliza de estación', kicker: 'Producción / Estaciones' }), [setHeader]);

  const loadIncidents = useCallback(async () => {
    try {
      setList(await lightRequest<IncidentList>('/incidents?limit=100'));
    } catch {
      /* status banner already reports a dead backend */
    }
  }, []);

  useEffect(() => {
    if (!status?.enabled) return;
    void lightRequest<Options>('/options').then(setOptions).catch(() => undefined);
  }, [status?.enabled]);

  useEffect(() => {
    if (!status?.enabled) return;
    void loadIncidents();
    const timer = window.setInterval(() => void loadIncidents(), 3000);
    return () => window.clearInterval(timer);
  }, [status?.enabled, loadIncidents]);

  // Reload the table as soon as the confirmed colour changes.
  useEffect(() => {
    if (status?.enabled) void loadIncidents();
  }, [status?.color, status?.active_incident_id, status?.enabled, loadIncidents]);

  const active = useMemo(
    () => list?.incidents.find((item) => item.id === status?.active_incident_id) ?? null,
    [list, status?.active_incident_id],
  );
  const editing = useMemo(
    () => list?.incidents.find((item) => item.id === editingId) ?? active,
    [list, editingId, active],
  );

  const run = async (key: string, path: string) => {
    setBusy(key);
    setFeedback(null);
    try {
      const result = await postCommand(path);
      setFeedback({ ok: result.ok, message: result.message });
      if (result.status) setStatus(result.status);
      void loadIncidents();
    } catch (reason) {
      setFeedback({ ok: false, message: reason instanceof Error ? reason.message : 'Error al enviar la orden.' });
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  if (!status) {
    return <div className="p-6 text-slate-500">{error ?? 'Cargando baliza…'}</div>;
  }

  const ready = status.ready;
  const red = ready && status.color === 'ROJO';
  const greenBlocked = Boolean(status.green_blocked_reason);
  const controls = [
    {
      key: 'red',
      label: 'Rojo · Detención',
      path: '/commands/red',
      className: 'bg-red-600 hover:bg-red-700 text-white',
      disabled: !ready,
      hint: 'Activa también la sirena.',
    },
    {
      key: 'yellow',
      label: 'Amarillo · Advertencia',
      path: '/commands/yellow',
      className: 'bg-amber-400 hover:bg-amber-500 text-amber-950',
      disabled: !ready || red,
      hint: red ? 'Bloqueado en rojo: vuelve a verde primero.' : undefined,
    },
    {
      key: 'green',
      label: 'Verde · Normal',
      path: '/commands/green',
      className: 'bg-emerald-600 hover:bg-emerald-700 text-white',
      disabled: !ready || greenBlocked,
      hint: status.green_blocked_reason ?? undefined,
    },
  ];

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">{status.station_label ?? 'Baliza de estación'}</h1>
          <div className="mt-2">
            <ConnectionChip status={status} />
          </div>
        </div>
        <Link
          to="/admin/station-light/diagnostics"
          className="inline-flex items-center gap-2 rounded-full border border-amber-300 bg-amber-50 px-4 py-2 text-sm font-semibold text-amber-900 hover:bg-amber-100"
        >
          <FlaskConical size={16} /> Diagnóstico y pruebas
        </Link>
      </div>

      {!status.enabled ? (
        <DisabledNotice status={status} />
      ) : (
        <>
          {error && <p className="text-sm text-red-700">{error}</p>}
          <NoticeBanner notice={status.notice} />
          <div className="grid gap-6 lg:grid-cols-[auto_1fr_minmax(18rem,22rem)]">
            <div className="flex justify-center rounded-xl border bg-white p-6">
              <TrafficLight status={status} />
            </div>

            <div className="space-y-3 rounded-xl border bg-white p-5">
              <p className="text-sm text-slate-600">
                Estado confirmado por el ESP32:{' '}
                <strong className="text-slate-900">
                  {ready && status.color ? COLOR_LABELS[status.color] : 'sin confirmar'}
                </strong>
                {status.pending_command && (
                  <span className="ml-2 text-amber-700">· esperando confirmación de {status.pending_command}</span>
                )}
              </p>
              {controls.map((control) => (
                <div key={control.key}>
                  <button
                    type="button"
                    disabled={control.disabled || busy !== null}
                    onClick={() => void run(control.key, control.path)}
                    className={clsx(
                      'w-full rounded-xl px-4 py-3 text-lg font-bold transition disabled:cursor-not-allowed disabled:opacity-40',
                      control.className,
                    )}
                  >
                    {busy === control.key ? 'Esperando al ESP32…' : control.label}
                  </button>
                  {control.hint && <p className="mt-1 text-xs text-slate-500">{control.hint}</p>}
                </div>
              ))}
              <button
                type="button"
                disabled={!ready || !status.siren_on || busy !== null}
                onClick={() => void run('silence', '/commands/silence-siren')}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 font-semibold text-slate-800 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <BellOff size={18} /> {busy === 'silence' ? 'Esperando al ESP32…' : 'Silenciar sirena'}
              </button>
              <p className="text-xs text-slate-500">
                Silenciar no cambia la luz ni cierra la incidencia. Volver a pulsar rojo la reactiva.
              </p>
              {feedback && (
                <p className={clsx('text-sm font-medium', feedback.ok ? 'text-emerald-700' : 'text-red-700')}>
                  {feedback.message}
                </p>
              )}
            </div>

            <div>
              {editing && options ? (
                <ReasonForm
                  key={editing.id}
                  incident={editing}
                  options={options}
                  onSaved={() => {
                    void loadIncidents();
                    void refresh();
                  }}
                />
              ) : (
                <div className="rounded-xl border border-dashed bg-white p-5 text-sm text-slate-500">
                  Sin incidencia activa. El formulario de motivo aparece aquí cuando el ESP32 confirma rojo o amarillo.
                </div>
              )}
              {editingId !== null && editingId !== active?.id && (
                <button
                  type="button"
                  onClick={() => setEditingId(null)}
                  className="mt-2 text-sm font-medium text-slate-600 underline"
                >
                  Volver a la incidencia actual
                </button>
              )}
            </div>
          </div>

          {list && (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
              {[
                ['Detenciones', list.summary.stops],
                ['Min. detenido', list.summary.stop_minutes],
                ['Advertencias', list.summary.warnings],
                ['Activas', list.summary.active],
                ['Sin motivo', list.summary.pending_reason],
              ].map(([label, value]) => (
                <div key={label} className="rounded-xl border bg-white p-4">
                  <p className="text-xs uppercase tracking-wide text-slate-500">{label}</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
                </div>
              ))}
            </div>
          )}

          <div className="overflow-hidden rounded-xl border bg-white">
            <div className="border-b px-5 py-3">
              <h2 className="font-semibold">Historial de incidencias</h2>
              <p className="text-xs text-slate-500">
                Solo se registran estados confirmados por el ESP32. Haz clic en una fila para completar su motivo.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    {['ID', 'Estación', 'Evento', 'Motivo', 'Criticidad', 'Inicio', 'Fin', 'Duración', 'Estado'].map(
                      (heading) => (
                        <th key={heading} className="px-4 py-2 font-medium">
                          {heading}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {list?.incidents.length ? (
                    list.incidents.map((item) => (
                      <tr
                        key={item.id}
                        onClick={() => setEditingId(item.id)}
                        className={clsx(
                          'cursor-pointer border-t hover:bg-slate-50',
                          item.id === editing?.id && 'bg-sky-50',
                        )}
                      >
                        <td className="px-4 py-2 tabular-nums">{item.id}</td>
                        <td className="px-4 py-2">
                          {item.station_label}
                          {item.simulated && (
                            <span className="ml-1 rounded bg-slate-200 px-1 text-[10px] font-bold uppercase">sim</span>
                          )}
                        </td>
                        <td className="px-4 py-2">
                          <span
                            className={clsx(
                              'mr-1.5 inline-block h-2.5 w-2.5 rounded-full',
                              item.light_color === 'ROJO' ? 'bg-red-500' : 'bg-amber-400',
                            )}
                          />
                          {EVENT_LABELS[item.event_type]}
                        </td>
                        <td className={clsx('px-4 py-2', item.needs_reason && 'font-semibold text-red-700')}>
                          {item.needs_reason ? 'Pendiente' : item.reason}
                        </td>
                        <td className="px-4 py-2">{item.criticality ? CRITICALITY_LABELS[item.criticality] : '—'}</td>
                        <td className="px-4 py-2 whitespace-nowrap">{formatDateTime(item.started_at)}</td>
                        <td className="px-4 py-2 whitespace-nowrap">{formatDateTime(item.ended_at)}</td>
                        <td className="px-4 py-2 whitespace-nowrap">{formatDuration(item.duration_seconds)}</td>
                        <td className="px-4 py-2">{item.status === 'active' ? 'Activa' : 'Resuelta'}</td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={9} className="px-4 py-6 text-center text-slate-500">
                        Aún no hay incidencias.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
