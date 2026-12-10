import { useCallback, useEffect, useRef, useState } from 'react';
import { LoaderCircle, Printer, Search, X } from 'lucide-react';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';

export type PanelLabelTarget = { work_unit_id: number; panel_definition_id: number };
type Preview = {
  data: { description: string; model: string; project: string; module: number; area: string; correlativo: string; label_date: string };
  missing_fields: string[];
  sources: Record<string, string>;
  svg: string;
  walls: string[];
};

async function labelRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_BASE_URL}/api/labels${path}`, {
    ...options, credentials: 'include', headers: { 'Content-Type': 'application/json', ...options.headers },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.detail === 'string' ? body.detail : response.status === 422
      ? 'Revisa los datos del panel en el catálogo antes de imprimir.'
      : `No se pudo completar la solicitud (${response.status}).`);
  }
  return response.json() as Promise<T>;
}

export function PanelLabelEditor({ target, audience, canPrint = true, onPrintingChange }: {
  target: PanelLabelTarget; audience: 'worker' | 'admin'; canPrint?: boolean; onPrintingChange?: (printing: boolean) => void;
}) {
  const [copies, setCopies] = useState(1);
  const [result, setResult] = useState<{ preview: Preview; key: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [printing, setPrinting] = useState(false);
  const printLock = useRef(false);
  // A multiwall prints one label per wall; null means all of them.
  const [wall, setWall] = useState<string | null>(null);
  const requestKey = JSON.stringify({ ...target, ...(wall ? { wall } : {}), copies });

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setError(null);
      setMessage(null);
      labelRequest<Preview>(`/${audience}/preview`, { method: 'POST', body: requestKey, signal: controller.signal })
        .then(preview => { if (!controller.signal.aborted) setResult({ preview, key: requestKey }); })
        .catch((reason: unknown) => {
          if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'No se pudo cargar la etiqueta.');
        });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [requestKey, audience]);

  const preview = result?.preview;
  const current = result?.key === requestKey;
  const print = async () => {
    if (!preview || !current || printLock.current) return;
    printLock.current = true;
    setPrinting(true);
    onPrintingChange?.(true);
    setError(null);
    setMessage(null);
    try {
      const response = await labelRequest<{ message: string }>(`/${audience}/print`, {
        method: 'POST', body: JSON.stringify({ ...target, ...(wall ? { wall } : {}), copies, label_date: preview.data.label_date }),
      });
      setMessage(response.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo enviar la etiqueta.');
    } finally {
      printLock.current = false;
      setPrinting(false);
      onPrintingChange?.(false);
    }
  };

  return <div className="space-y-5">
    {preview ? <>
      <img className={`w-full border border-gray-300 bg-white ${current ? '' : 'opacity-50'}`}
        src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(preview.svg)}`} alt={`Etiqueta de ${preview.data.description}, módulo ${preview.data.module}`} />
      {preview.walls.length > 1 && <div className="space-y-2">
        <div role="group" aria-label="Paredes del multiwall" className="flex flex-wrap gap-2">
          {[null, ...preview.walls].map(option => <button key={option ?? 'todas'} type="button" disabled={printing}
            aria-pressed={wall === option} onClick={() => setWall(option)}
            className={`rounded-full border px-4 py-2 text-sm font-semibold ${wall === option ? 'border-blue-700 bg-blue-700 text-white' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
            {option ?? `Todas (${preview.walls.length})`}
          </button>)}
        </div>
        <p className="text-sm text-gray-500">
          {wall ? `Se imprime solo la pared ${wall}.` : `Se imprime una etiqueta por pared, ${preview.walls.length} en total. Vista previa: ${preview.data.description}.`}
        </p>
      </div>}
      <fieldset disabled={printing} className="space-y-4">
        <label className="flex items-center gap-3 text-sm font-semibold">Copias
          <input type="number" min={1} max={10} value={copies} className="w-20 rounded-lg border border-gray-300 px-3 py-2"
            onChange={event => setCopies(Math.max(1, Math.min(10, Number(event.target.value) || 1)))} />
        </label>
      </fieldset>
    </> : !error && <p className="text-sm text-gray-500">Cargando etiqueta…</p>}
    {preview && preview.missing_fields.length > 0 && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
      Faltan datos en el catálogo o la orden de trabajo: {preview.missing_fields.map(field => ({ description: 'Panel', model: 'Modelo', project: 'Proyecto', area: 'Área', correlativo: 'Correlativo' }[field] ?? field)).join(', ')}. Solicita su actualización antes de imprimir.
    </p>}
    {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}
    {message && <p role="status" className="rounded-lg bg-green-50 p-3 text-sm text-green-800">{message}</p>}
    <button type="button" onClick={() => void print()} disabled={!canPrint || !current || !preview || preview.missing_fields.length > 0 || printing}
      aria-label={printing ? 'Enviando etiqueta' : message ? 'Imprimir otra copia' : 'Imprimir etiqueta'}
      title={printing ? 'Enviando etiqueta' : message ? 'Imprimir otra copia' : 'Imprimir etiqueta'}
      className="flex h-12 w-12 items-center justify-center rounded-full bg-blue-700 text-white disabled:opacity-40">
      {printing ? <LoaderCircle size={24} className="animate-spin" aria-hidden="true" /> : <Printer size={24} aria-hidden="true" />}
    </button>
  </div>;
}

export function PanelLabelDialog({ target, onClose, title = 'Etiqueta del panel' }: { target: PanelLabelTarget; onClose: () => void; title?: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [printing, setPrinting] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} onClose={onClose} onCancel={event => { if (printing) event.preventDefault(); }} aria-labelledby="panel-label-title" className="w-[min(900px,95vw)] max-h-[90vh] rounded-2xl p-6 shadow-xl backdrop:bg-gray-900/40">
    <div className="mb-5 flex items-center justify-between gap-4">
      <h2 id="panel-label-title" className="text-xl font-semibold">{title}</h2>
      <button type="button" disabled={printing} onClick={onClose} aria-label="Cerrar" className="rounded-full p-2 hover:bg-gray-100 disabled:opacity-40"><X /></button>
    </div>
    <PanelLabelEditor target={target} audience="worker" onPrintingChange={setPrinting} />
  </dialog>;
}

type FinishedPanel = PanelLabelTarget & {
  panel_code: string; project_name: string; house_identifier: string | null; module_number: number; finished_at: string;
};
const FINISHED_PAGE_SIZE = 20;

const finishedWhen = (iso: string) => {
  const finished = new Date(iso);
  const time = finished.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' });
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return `hoy ${time}`;
  if (days === 1) return `ayer ${time}`;
  return `${finished.toLocaleDateString('es-CL', { day: '2-digit', month: '2-digit', year: '2-digit' })} ${time}`;
};

/** Panels already finished at Framing, newest first, so an operator can print their label again. */
export function PanelReprintDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const latestRequest = useRef(0);
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<FinishedPanel[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<PanelLabelTarget | null>(null);

  const load = useCallback(async (offset: number, search: string) => {
    const request = ++latestRequest.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ q: search, offset: String(offset), limit: String(FINISHED_PAGE_SIZE) });
      const page = await labelRequest<{ items: FinishedPanel[]; has_more: boolean }>(`/worker/finished-panels?${params}`);
      if (request !== latestRequest.current) return;
      setItems(previous => offset === 0 ? page.items : [...previous, ...page.items]);
      setHasMore(page.has_more);
    } catch (reason) {
      if (request === latestRequest.current) setError(reason instanceof Error ? reason.message : 'No se pudo cargar la lista.');
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(0, query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query, load]);

  return <dialog ref={dialog} onClose={onClose} aria-labelledby="panel-reprint-title" className="w-[min(640px,95vw)] max-h-[85vh] overflow-y-auto rounded-2xl p-6 shadow-xl backdrop:bg-gray-900/40">
    <div className="flex items-center justify-between gap-4">
      <h2 id="panel-reprint-title" className="text-xl font-semibold">Reimprimir etiqueta</h2>
      <button type="button" onClick={onClose} aria-label="Cerrar" className="rounded-full p-2 hover:bg-gray-100"><X /></button>
    </div>
    <label className="mt-4 flex items-center gap-2 rounded-xl border border-gray-300 px-3 py-2.5 focus-within:border-blue-500">
      <Search size={18} className="text-gray-400" aria-hidden="true" />
      <input type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label="Buscar panel terminado"
        placeholder="Buscar casa, módulo o panel" className="w-full bg-transparent text-base outline-none" />
    </label>
    <p className="mb-1 mt-4 text-[11px] font-semibold uppercase tracking-[0.3em] text-gray-400">
      {query.trim() ? 'Resultados' : 'Terminados recientemente en Framing'}
    </p>
    <ul className="divide-y divide-gray-100">
      {items.map(item => <li key={`${item.work_unit_id}-${item.panel_definition_id}`}>
        <button type="button" onClick={() => setTarget({ work_unit_id: item.work_unit_id, panel_definition_id: item.panel_definition_id })}
          className="flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left hover:bg-gray-50">
          <span className="min-w-0 flex-1">
            <span className="block font-semibold text-gray-900">{item.panel_code}</span>
            <span className="block text-sm text-gray-500">
              {item.house_identifier ?? item.project_name} · MD{item.module_number} · terminado {finishedWhen(item.finished_at)}
            </span>
          </span>
          <span className="flex h-10 w-10 flex-none items-center justify-center rounded-full bg-blue-50 text-blue-700"><Printer size={20} aria-hidden="true" /></span>
        </button>
      </li>)}
    </ul>
    {loading && items.length === 0 && <p className="py-4 text-sm text-gray-500">Cargando…</p>}
    {!loading && !error && items.length === 0 && <p className="py-4 text-sm text-gray-500">
      {query.trim() ? 'No hay paneles terminados que coincidan.' : 'Aún no hay paneles terminados en Framing.'}
    </p>}
    {error && <p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}
    {hasMore && <button type="button" disabled={loading} onClick={() => void load(items.length, query.trim())}
      className="mt-3 w-full rounded-xl border border-gray-200 py-2.5 text-sm font-semibold text-blue-700 hover:bg-gray-50 disabled:opacity-50">
      {loading ? 'Cargando…' : 'Ver más'}
    </button>}
    {target && <PanelLabelDialog title="Reimprimir etiqueta" target={target} onClose={() => setTarget(null)} />}
  </dialog>;
}
