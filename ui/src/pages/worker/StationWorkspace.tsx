import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  AlertTriangle,
  Bell,
  CheckSquare,
  FastForward,
  LogOut,
  MessageSquare,
  Pause,
  Play,
  Printer,
  Users,
  X,
} from 'lucide-react';
import clsx from 'clsx';
import { PanelLabelDialog, PanelReprintDialog } from '../../components/PanelLabel';
import type { PanelLabelTarget } from '../../components/PanelLabel';
import { useNavigate } from 'react-router-dom';
import type { StationContext } from '../../utils/stationContext';
import {
  AUTOFOCUS_PREV_CONTEXT_KEY,
  SPECIFIC_STATION_ID_STORAGE_KEY,
  STATION_CONTEXT_STORAGE_KEY,
  formatStationContext,
  formatStationLabel,
  getAssemblySequenceOrders,
  getContextLabel,
  getStationsForContext,
  isStationInContext,
  parseStationContext,
} from '../../utils/stationContext';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';
const MAX_W1_PLANNED = 10;

const createRequestId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
};

type Worker = {
  id: number;
  first_name: string;
  last_name: string;
  active: boolean;
  login_required: boolean;
  assigned_station_ids?: number[] | null;
};

const firstNamePart = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  return trimmed.split(/\s+/)[0] ?? '';
};

const surnamePart = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) {
    return parts[0] ?? '';
  }
  return parts[parts.length - 2] ?? '';
};

const formatWorkerDisplayName = (worker: Pick<Worker, 'first_name' | 'last_name'>): string => {
  const first = firstNamePart(worker.first_name);
  const last = surnamePart(worker.last_name);
  return [first, last].filter(Boolean).join(' ');
};

const formatWorkerFullName = (worker: Pick<Worker, 'first_name' | 'last_name'>): string =>
  `${worker.first_name} ${worker.last_name}`.trim();

const formatWorkerDisplayNameFromFullName = (fullName: string): string => {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) {
    return parts[0] ?? '';
  }
  if (parts.length === 2) {
    return parts.join(' ');
  }
  return `${parts[0]} ${parts[parts.length - 2]}`;
};

const isModuleMoveTask = (task: StationTask): boolean =>
  task.advance_trigger && task.scope.toLowerCase() === 'module';

const normalizeQrValue = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

type Station = {
  id: number;
  name: string;
  role: string;
  line_type: string | null;
  sequence_order: number | null;
};

const formatStationRoleLabel = (role: Station['role']): string => {
  if (role === 'Panels') {
    return 'Paneles';
  }
  if (role === 'Assembly') {
    return 'Terminaciones';
  }
  if (role === 'AUX') {
    return 'Auxiliares';
  }
  return role;
};

type StationPickerMode =
  | { kind: 'station_list' }
  | { kind: 'panel_line' }
  | { kind: 'aux' }
  | { kind: 'assembly_sequence'; sequenceOrder: number };

type PauseReason = {
  id: number;
  name: string;
  applicable_station_ids: number[] | null;
};

type CommentTemplate = {
  id: number;
  text: string;
  applicable_station_ids: number[] | null;
};

type StationTask = {
  task_definition_id: number;
  task_instance_id: number | null;
  name: string;
  scope: string;
  station_sequence_order: number | null;
  status: string;
  skippable: boolean;
  concurrent_allowed: boolean;
  advance_trigger: boolean;
  dependencies_satisfied?: boolean;
  dependencies_missing_names?: string[];
  worker_allowed?: boolean;
  allowed_worker_names?: string[];
  started_at: string | null;
  completed_at: string | null;
  notes: string | null;
  current_worker_participating?: boolean;
  active_participant_count?: number;
  backlog?: boolean;
  rework_task_id?: number | null;
};

const buildTaskNameKey = (task: StationTask, workItemId: string): string =>
  `${workItemId}-${task.task_instance_id ?? `definition-${task.task_definition_id}`}`;

type StationWorkItem = {
  id: string;
  scope: string;
  work_unit_id: number;
  panel_unit_id: number | null;
  panel_definition_id: number | null;
  module_number: number;
  project_name: string;
  house_identifier: string;
  house_type_name: string;
  sub_type_name: string | null;
  panel_code: string | null;
  status: string;
  tasks: StationTask[];
  other_tasks: StationTask[];
  backlog_tasks: StationTask[];
  conditions: StationCondition[];
  recommended: boolean;
};

type StationCondition = {
  id: number;
  name: string;
  values: Array<{
    id: number;
    name: string;
  }>;
};

type StationSnapshot = {
  station: Station;
  work_items: StationWorkItem[];
  planned_total_count?: number;
  pause_reasons: PauseReason[];
  comment_templates: CommentTemplate[];
  worker_active_nonconcurrent_task_instance_ids?: number[];
  qc_rework_tasks?: StationQCReworkTask[];
  qc_notification_count?: number;
};

type WorkerSessionResponse = {
  worker: Worker;
  station_id: number | null;
  require_pin_change: boolean;
  idle_timeout_seconds: number | null;
};

type TaskRegularCrewResponse = {
  worker_ids: number[];
};

type WorkerActiveTask = {
  task_instance_id: number;
  task_definition_id: number;
  task_name: string;
  scope: string;
  concurrent_allowed: boolean;
  advance_trigger: boolean;
  station_id: number;
  current_station_id: number | null;
  work_unit_id: number;
  panel_unit_id: number | null;
  module_number: number | null;
  project_name: string | null;
  house_identifier: string | null;
  panel_code: string | null;
  rework_task_id: number | null;
  status: string;
  started_at: string | null;
  notes: string | null;
};

type WorkerFrequentTask = {
  task_definition_id: number;
  completions: number;
};

type StartConfirmContext = {
  task: StationTask;
  workItem: StationWorkItem;
  workerIds?: number[];
  returnModal: 'crew' | null;
};

type StationQCReworkTask = {
  id: number;
  check_instance_id: number;
  check_name: string | null;
  description: string;
  status: string;
  task_status: string | null;
  work_unit_id: number;
  panel_unit_id: number | null;
  module_number: number;
  panel_code: string | null;
  station_id: number | null;
  created_at: string;
  panel_left_line?: boolean;
  failure_notes: string | null;
  failure_modes: string[];
  evidence: Array<{
    uri: string;
    mime_type: string | null;
  }>;
};

const buildHeaders = (options: RequestInit): Headers => {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return headers;
};

const apiRequest = async <T,>(path: string, options: RequestInit = {}): Promise<T> => {
  const requestId = createRequestId();
  const headers = buildHeaders(options);
  headers.set('x-request-id', requestId);
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers,
    credentials: 'include',
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || `Solicitud fallida (${response.status})`);
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
};

const parseStoredStationId = (value: string | null): number | null => {
  if (!value) {
    return null;
  }
  const id = Number(value);
  return Number.isNaN(id) ? null : id;
};

const modeFromContext = (context: StationContext | null): StationPickerMode => {
  if (!context) {
    return { kind: 'station_list' };
  }
  if (context.kind === 'panel_line') {
    return { kind: 'panel_line' };
  }
  if (context.kind === 'aux') {
    return { kind: 'aux' };
  }
  if (context.kind === 'assembly_sequence') {
    return { kind: 'assembly_sequence', sequenceOrder: context.sequenceOrder };
  }
  return { kind: 'station_list' };
};

const persistStationContext = (context: StationContext | null) => {
  if (!context) {
    localStorage.removeItem(STATION_CONTEXT_STORAGE_KEY);
    return;
  }
  localStorage.setItem(STATION_CONTEXT_STORAGE_KEY, formatStationContext(context));
};

const persistSpecificStationId = (stationId: number | null) => {
  if (stationId === null) {
    localStorage.removeItem(SPECIFIC_STATION_ID_STORAGE_KEY);
    return;
  }
  localStorage.setItem(SPECIFIC_STATION_ID_STORAGE_KEY, String(stationId));
};

const pickAutoFocusTarget = (tasks: WorkerActiveTask[]): WorkerActiveTask | null => {
  if (tasks.length === 0) {
    return null;
  }
  const inProgress = tasks.filter((task) => task.status === 'InProgress');
  if (inProgress.length === 0) {
    return null;
  }
  return inProgress.sort((a, b) => {
    const aTime = a.started_at ? Date.parse(a.started_at) : 0;
    const bTime = b.started_at ? Date.parse(b.started_at) : 0;
    if (aTime !== bTime) {
      return bTime - aTime;
    }
    return b.task_instance_id - a.task_instance_id;
  })[0];
};

const resolveAutoFocusStationId = (task: WorkerActiveTask): number =>
  task.current_station_id ?? task.station_id;

const buildAutoFocusNotice = (station: Station | null, task: WorkerActiveTask): string => {
  const stationLabel = station ? formatStationLabel(station) : 'la estacion de tu tarea';
  const moduleLabel = task.module_number !== null ? ` Modulo ${task.module_number}` : '';
  const panelLabel = task.panel_code ? ` Panel ${task.panel_code}` : '';
  return `Tienes una tarea activa en ${stationLabel}${moduleLabel}${panelLabel}.`;
};

const StationWorkspace: React.FC = () => {
  const navigate = useNavigate();
  const [worker, setWorker] = useState<Worker | null>(null);
  const [stations, setStations] = useState<Station[]>([]);
  const [selectedStationId, setSelectedStationId] = useState<number | null>(null);
  const [stationContext, setStationContext] = useState<StationContext | null>(null);
  const [snapshot, setSnapshot] = useState<StationSnapshot | null>(null);
  const [selectedWorkItemId, setSelectedWorkItemId] = useState<string | null>(null);
  const [labelTarget, setLabelTarget] = useState<PanelLabelTarget | null>(null);
  const [reprintOpen, setReprintOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [idleTimeoutMs, setIdleTimeoutMs] = useState<number | null>(null);
  const [showContextPicker, setShowContextPicker] = useState(false);
  const [showStationPicker, setShowStationPicker] = useState(false);
  const [stationPickerMode, setStationPickerMode] = useState<StationPickerMode>({
    kind: 'station_list',
  });
  const [autoFocusTarget, setAutoFocusTarget] = useState<WorkerActiveTask | null>(null);
  const [autoFocusNotice, setAutoFocusNotice] = useState<string | null>(null);
  const [showAutoFocusWarningModal, setShowAutoFocusWarningModal] = useState(false);
  const [activeModal, setActiveModal] = useState<
    | 'pause'
    | 'skip'
    | 'comments'
    | 'crew'
    | 'other_tasks'
    | 'rework_details'
    | 'start_confirm'
    | null
  >(null);
  const [selectedTask, setSelectedTask] = useState<StationTask | null>(null);
  const [selectedTaskWorkItem, setSelectedTaskWorkItem] = useState<StationWorkItem | null>(null);
  const [selectedRework, setSelectedRework] = useState<StationQCReworkTask | null>(null);
  const [selectedReworkEvidence, setSelectedReworkEvidence] = useState<{
    uri: string;
    mime_type: string | null;
  } | null>(null);
  const [reworkImageZoom, setReworkImageZoom] = useState(1);
  const [startConfirmContext, setStartConfirmContext] = useState<StartConfirmContext | null>(
    null
  );
  const [startConfirmSeconds, setStartConfirmSeconds] = useState(0);
  const [reasonText, setReasonText] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [commentError, setCommentError] = useState<string | null>(null);
  const [crewWorkers, setCrewWorkers] = useState<Worker[]>([]);
  const [crewSelection, setCrewSelection] = useState<number[]>([]);
  const [crewBusyWorkerIds, setCrewBusyWorkerIds] = useState<number[]>([]);
  const [expandedTaskNames, setExpandedTaskNames] = useState<Set<string>>(() => new Set());
  const [crewQuery, setCrewQuery] = useState('');
  const [regularCrewByTaskId, setRegularCrewByTaskId] = useState<Record<number, number[]>>({});
  const [frequentTaskDefinitionIds, setFrequentTaskDefinitionIds] = useState<Set<number>>(
    () => new Set()
  );
  const [submitting, setSubmitting] = useState(false);
  const idleTimerRef = useRef<number | null>(null);
  const snapshotRequestIdRef = useRef(0);
  const crewWorkersLoadingRef = useRef(false);
  const quickCrewPrefetchAttemptedRef = useRef(false);
  const lastSelectedWorkItemRef = useRef<{
    work_unit_id: number;
    panel_unit_id: number | null;
    panel_definition_id: number | null;
  } | null>(null);

  const selectedStation = useMemo(
    () => stations.find((station) => station.id === selectedStationId) ?? null,
    [stations, selectedStationId]
  );

  const selectedWorkItem = useMemo(
    () => snapshot?.work_items.find((item) => item.id === selectedWorkItemId) ?? null,
    [snapshot, selectedWorkItemId]
  );

  const autoFocusTargetStationId = autoFocusTarget ? resolveAutoFocusStationId(autoFocusTarget) : null;
  const autoFocusTargetStation = useMemo(
    () => stations.find((station) => station.id === autoFocusTargetStationId) ?? null,
    [autoFocusTargetStationId, stations]
  );
  const activeTaskElsewhere =
    selectedStationId !== null &&
    autoFocusTarget !== null &&
    autoFocusTargetStationId !== null &&
    selectedStationId !== autoFocusTargetStationId;
  const activeTaskOnAnotherLine = useMemo(() => {
    if (!selectedStation || !autoFocusTargetStation) {
      return false;
    }
    if (
      selectedStation.role !== 'Assembly' ||
      autoFocusTargetStation.role !== 'Assembly'
    ) {
      return false;
    }
    if (
      selectedStation.sequence_order === null ||
      autoFocusTargetStation.sequence_order === null
    ) {
      return false;
    }
    if (selectedStation.sequence_order !== autoFocusTargetStation.sequence_order) {
      return false;
    }
    if (!selectedStation.line_type || !autoFocusTargetStation.line_type) {
      return false;
    }
    return selectedStation.line_type !== autoFocusTargetStation.line_type;
  }, [autoFocusTargetStation, selectedStation]);
  const selectedStationContinueLabel = selectedStation
    ? formatStationLabel(selectedStation)
    : null;

  const activeTaskProxy = useMemo<StationTask | null>(() => {
    if (!autoFocusTarget) {
      return null;
    }
    return {
      task_definition_id: autoFocusTarget.task_definition_id,
      task_instance_id: autoFocusTarget.task_instance_id,
      name: autoFocusTarget.task_name,
      scope: autoFocusTarget.scope,
      station_sequence_order: null,
      status: autoFocusTarget.status,
      skippable: false,
      concurrent_allowed: autoFocusTarget.concurrent_allowed,
      advance_trigger: autoFocusTarget.advance_trigger,
      dependencies_satisfied: true,
      worker_allowed: true,
      started_at: autoFocusTarget.started_at,
      completed_at: null,
      notes: autoFocusTarget.notes,
      current_worker_participating: true,
      active_participant_count: 1,
      rework_task_id: autoFocusTarget.rework_task_id ?? null,
    };
  }, [autoFocusTarget]);

  const autoFocusNoticeDetails = useMemo(() => {
    if (!autoFocusNotice || !autoFocusTarget) {
      return null;
    }
    return {
      stationLabel: autoFocusTargetStation ? formatStationLabel(autoFocusTargetStation) : null,
      stationMeta: autoFocusTargetStation
        ? `${formatStationRoleLabel(autoFocusTargetStation.role)}${
            autoFocusTargetStation.line_type ? ` - Linea ${autoFocusTargetStation.line_type}` : ''
          }`
        : null,
      projectLabel: autoFocusTarget.project_name,
      houseLabel: autoFocusTarget.house_identifier,
      moduleLabel:
        autoFocusTarget.module_number !== null ? `Modulo ${autoFocusTarget.module_number}` : null,
      panelLabel: autoFocusTarget.panel_code ? `Panel ${autoFocusTarget.panel_code}` : null,
    };
  }, [autoFocusNotice, autoFocusTarget, autoFocusTargetStation]);

  const isPanelStation = selectedStation?.role === 'Panels';

  useEffect(() => {
    if (!selectedWorkItem) {
      return;
    }
    lastSelectedWorkItemRef.current = {
      work_unit_id: selectedWorkItem.work_unit_id,
      panel_unit_id: selectedWorkItem.panel_unit_id,
      panel_definition_id: selectedWorkItem.panel_definition_id,
    };
  }, [selectedWorkItem]);

  useEffect(() => {
    if (activeModal !== 'start_confirm') {
      return;
    }
    if (startConfirmSeconds <= 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setStartConfirmSeconds((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [activeModal, startConfirmSeconds]);

  const toggleTaskNameExpansion = useCallback((key: string) => {
    setExpandedTaskNames((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const assemblySequenceOrders = useMemo(
    () => getAssemblySequenceOrders(stations),
    [stations]
  );

  const contextOptions = useMemo(() => {
    const options: Array<{
      label: string;
      mode: StationPickerMode;
      context: StationContext | null;
    }> = [
      { label: 'Estacion especifica', mode: { kind: 'station_list' }, context: null },
    ];
    if (stations.some((station) => station.role === 'Panels')) {
      options.push({
        label: getContextLabel({ kind: 'panel_line' }, stations),
        mode: { kind: 'panel_line' },
        context: { kind: 'panel_line' },
      });
    }
    assemblySequenceOrders.forEach((order) => {
      options.push({
        label: getContextLabel({ kind: 'assembly_sequence', sequenceOrder: order }, stations),
        mode: { kind: 'assembly_sequence', sequenceOrder: order },
        context: { kind: 'assembly_sequence', sequenceOrder: order },
      });
    });
    if (stations.some((station) => station.role === 'AUX')) {
      options.push({
        label: getContextLabel({ kind: 'aux' }, stations),
        mode: { kind: 'aux' },
        context: { kind: 'aux' },
      });
    }
    return options;
  }, [assemblySequenceOrders, stations]);

  const stationPickerStations = useMemo(() => {
    if (stationPickerMode.kind === 'panel_line') {
      return getStationsForContext(stations, { kind: 'panel_line' });
    }
    if (stationPickerMode.kind === 'aux') {
      return getStationsForContext(stations, { kind: 'aux' });
    }
    if (stationPickerMode.kind === 'assembly_sequence') {
      return getStationsForContext(stations, {
        kind: 'assembly_sequence',
        sequenceOrder: stationPickerMode.sequenceOrder,
      });
    }
    return [...stations].sort((a, b) => a.id - b.id);
  }, [stationPickerMode, stations]);

  const stationSelectionRequired =
    stationContext !== null && stationContext.kind !== 'station' && !selectedStationId;
  const contextSelectionRequired = stationContext === null;

  const sessionStations = useMemo(() => {
    if (!stationContext || stationContext.kind === 'station') {
      return [];
    }
    return getStationsForContext(stations, stationContext);
  }, [stationContext, stations]);

  const workItems = useMemo(() => snapshot?.work_items ?? [], [snapshot?.work_items]);
  const isW1 = selectedStation?.role === 'Panels' && selectedStation.sequence_order === 1;
  const isMagazineStation = selectedStation?.role === 'Magazine';
  const isFramingWorker = Boolean(
    worker && selectedStation?.role === 'Panels' && selectedStation.name.trim().toLowerCase() === 'framing'
  );
  const plannedTotalOverride = snapshot?.planned_total_count;
  const { recommendedItem, inProgressItems, plannedItems, otherItems, plannedTotalCount } =
    useMemo(() => {
      if (!isW1) {
        return {
          recommendedItem: null,
          inProgressItems: workItems,
          plannedItems: [],
          otherItems: [],
          plannedTotalCount: 0,
        };
      }
      let recommended: StationWorkItem | null = null;
      const inProgress: StationWorkItem[] = [];
      const planned: StationWorkItem[] = [];
      const other: StationWorkItem[] = [];
      let plannedCount = 0;
      for (const item of workItems) {
        if (item.recommended && !recommended) {
          recommended = item;
          continue;
        }
        if (item.status === 'InProgress') {
          inProgress.push(item);
          continue;
        }
        if (item.status === 'Planned') {
          plannedCount += 1;
          if (planned.length < MAX_W1_PLANNED) {
            planned.push(item);
          }
          continue;
        }
        other.push(item);
      }
      return {
        recommendedItem: recommended,
        inProgressItems: inProgress,
        plannedItems: planned,
        otherItems: other,
        plannedTotalCount: plannedTotalOverride ?? plannedCount,
      };
    }, [isW1, plannedTotalOverride, workItems]);

  const pauseReasons = snapshot?.pause_reasons ?? [];
  const commentTemplates = snapshot?.comment_templates ?? [];
  const hasLongCommentTemplateList = commentTemplates.length > 6;
  const activeNonConcurrentTaskIds = useMemo(
    () => snapshot?.worker_active_nonconcurrent_task_instance_ids ?? [],
    [snapshot?.worker_active_nonconcurrent_task_instance_ids]
  );
  const qcReworkTasks = useMemo(() => snapshot?.qc_rework_tasks ?? [], [snapshot?.qc_rework_tasks]);
  const qcNotificationCount = snapshot?.qc_notification_count ?? 0;
  const reworkBelongsToWorkItem = useCallback(
    (rework: StationQCReworkTask, item: StationWorkItem) => {
      if (rework.work_unit_id !== item.work_unit_id) {
        return false;
      }
      if (item.panel_unit_id) {
        return rework.panel_unit_id === item.panel_unit_id;
      }
      // Module items also carry reworks of panels that already left the panel line.
      return rework.panel_unit_id === null || Boolean(rework.panel_left_line);
    },
    []
  );
  const selectedReworkTasks = useMemo(() => {
    if (!selectedWorkItem) {
      return [];
    }
    return qcReworkTasks.filter((rework) => reworkBelongsToWorkItem(rework, selectedWorkItem));
  }, [qcReworkTasks, reworkBelongsToWorkItem, selectedWorkItem]);

  const formatReworkStatus = (status: string) => {
    switch (status) {
      case 'Open':
        return 'Abierto';
      case 'InProgress':
        return 'En curso';
      case 'Done':
        return 'Completado';
      case 'Canceled':
        return 'Cancelado';
      default:
        return status;
    }
  };

  const reworkStatusClass = (status: string) => {
    switch (status) {
      case 'Open':
        return 'bg-amber-100 text-amber-700 border-amber-200';
      case 'InProgress':
        return 'bg-blue-100 text-blue-700 border-blue-200';
      case 'Done':
        return 'bg-emerald-100 text-emerald-700 border-emerald-200';
      case 'Canceled':
        return 'bg-gray-100 text-gray-600 border-gray-200';
      default:
        return 'bg-gray-100 text-gray-600 border-gray-200';
    }
  };

  const formatReworkDisplayTitle = (rework: StationQCReworkTask): string =>
    rework.check_name
      ? `Check de calidad fallado: ${rework.check_name}`
      : 'Check de calidad fallado';

  const hasBlockingNonConcurrent = useCallback(
    (taskInstanceId?: number | null) => {
      if (activeNonConcurrentTaskIds.length === 0) {
        return false;
      }
      if (!taskInstanceId) {
        return true;
      }
      return activeNonConcurrentTaskIds.some((id) => id !== taskInstanceId);
    },
    [activeNonConcurrentTaskIds]
  );

  const canStartTask = useCallback(
    (task: StationTask, taskInstanceId?: number | null) => {
      if (task.concurrent_allowed) {
        return true;
      }
      return !hasBlockingNonConcurrent(taskInstanceId);
    },
    [hasBlockingNonConcurrent]
  );

  const isDependenciesSatisfied = (task: StationTask) => task.dependencies_satisfied ?? true;

  const isWorkerAllowed = (task: StationTask, workerParticipating: boolean) =>
    (task.worker_allowed ?? true) || workerParticipating;

  const dependencyBlockedLabel = (task: StationTask) => {
    if (isDependenciesSatisfied(task)) {
      return '';
    }
    const missing = task.dependencies_missing_names ?? [];
    if (missing.length === 0) {
      return 'Falta terminar tareas requeridas.';
    }
    return `Falta terminar ${missing.join(', ')}`;
  };

  const workerRestrictionLabel = (task: StationTask) => {
    if (task.worker_allowed ?? true) {
      return '';
    }
    const names = (task.allowed_worker_names ?? []).map(formatWorkerDisplayNameFromFullName);
    if (names.length === 0) {
      return 'Restringido a trabajadores asignados.';
    }
    return `Restringido a ${names.join(', ')}`;
  };

  const buildBlockReason = ({
    dependencyMessage,
    workerMessage,
    concurrencyBlocked,
    concurrencyAction,
  }: {
    dependencyMessage?: string;
    workerMessage?: string;
    concurrencyBlocked?: boolean;
    concurrencyAction?: string;
  }) => {
    const reasons: string[] = [];
    const actionLabelMap: Record<string, string> = {
      starting: 'iniciar',
      resuming: 'reanudar',
      joining: 'unirse',
    };
    const actionLabel = concurrencyAction ? actionLabelMap[concurrencyAction] ?? 'iniciar' : 'iniciar';
    if (dependencyMessage) {
      reasons.push(dependencyMessage);
    }
    if (workerMessage) {
      reasons.push(workerMessage);
    }
    if (concurrencyBlocked) {
      reasons.push(`Termina tu tarea actual antes de ${actionLabel} otra.`);
    }
    return reasons.join(' ');
  };

  const handleLogout = useCallback(async () => {
    try {
      await apiRequest('/api/worker-sessions/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    const prevContext = localStorage.getItem(AUTOFOCUS_PREV_CONTEXT_KEY);
    if (prevContext) {
      localStorage.setItem(STATION_CONTEXT_STORAGE_KEY, prevContext);
      localStorage.removeItem(AUTOFOCUS_PREV_CONTEXT_KEY);
    }
    persistSpecificStationId(null);
    navigate('/login');
  }, [navigate]);

  const loadSnapshot = useCallback(async (stationId: number) => {
    const requestId = snapshotRequestIdRef.current + 1;
    snapshotRequestIdRef.current = requestId;
    setSnapshotLoading(true);
    try {
      const data = await apiRequest<StationSnapshot>(
        `/api/worker-stations/${stationId}/snapshot?planned_limit=${MAX_W1_PLANNED}`
      );
      if (snapshotRequestIdRef.current !== requestId) {
        return;
      }
      setSnapshot(data);
      setError(null);
    } catch (err) {
      if (snapshotRequestIdRef.current !== requestId) {
        return;
      }
      const message = err instanceof Error ? err.message : 'No se pudo cargar la estacion.';
      setError(message);
    } finally {
      if (snapshotRequestIdRef.current === requestId) {
        setSnapshotLoading(false);
      }
    }
  }, []);

  const refreshSnapshot = useCallback(async () => {
    if (!selectedStationId) {
      return;
    }
    await loadSnapshot(selectedStationId);
  }, [loadSnapshot, selectedStationId]);

  const updateWorkerSessionStation = useCallback(async (stationId: number) => {
    await apiRequest('/api/worker-sessions/station', {
      method: 'PUT',
      body: JSON.stringify({ station_id: stationId }),
    });
  }, []);

  const refreshActiveTaskTarget = useCallback(async () => {
    try {
      const tasks = await apiRequest<WorkerActiveTask[]>('/api/worker-tasks/active');
      setAutoFocusTarget(pickAutoFocusTarget(tasks));
    } catch {
      setAutoFocusTarget(null);
    }
  }, []);

  const refreshFrequentTaskDefinitions = useCallback(async () => {
    try {
      const frequentTasks = await apiRequest<WorkerFrequentTask[]>('/api/worker-tasks/frequent');
      setFrequentTaskDefinitionIds(
        new Set(frequentTasks.map((task) => task.task_definition_id))
      );
    } catch {
      setFrequentTaskDefinitionIds(new Set());
    }
  }, []);

  useEffect(() => {
    const bootstrap = async () => {
      setLoading(true);
      try {
        const session = await apiRequest<WorkerSessionResponse>('/api/worker-sessions/me');
        setWorker(session.worker);
        setIdleTimeoutMs(
          session.idle_timeout_seconds ? session.idle_timeout_seconds * 1000 : null
        );
        const stationData = await apiRequest<Station[]>('/api/stations');
        setStations(stationData);
        const storedContext = parseStationContext(
          localStorage.getItem(STATION_CONTEXT_STORAGE_KEY)
        );
        const storedStationId = parseStoredStationId(
          localStorage.getItem(SPECIFIC_STATION_ID_STORAGE_KEY)
        );
        let resolvedContext = storedContext;
        if (!resolvedContext) {
          const fallbackStationId = session.station_id ?? storedStationId;
          if (fallbackStationId && stationData.some((station) => station.id === fallbackStationId)) {
            resolvedContext = { kind: 'station', stationId: fallbackStationId };
            persistStationContext(resolvedContext);
          }
        }
        let normalizedContext = resolvedContext;
        if (normalizedContext && normalizedContext.kind === 'station') {
          const stationId = normalizedContext.stationId;
          const exists = stationData.some((station) => station.id === stationId);
          if (!exists) {
            normalizedContext = null;
          }
        }
        setStationContext(normalizedContext);
        setStationPickerMode(modeFromContext(normalizedContext));
        let resolvedStationId: number | null = null;
        if (normalizedContext && normalizedContext.kind === 'station') {
          resolvedStationId = normalizedContext.stationId;
        } else if (normalizedContext) {
          const candidateId = session.station_id ?? storedStationId;
          if (candidateId) {
            const station = stationData.find((item) => item.id === candidateId);
            if (station && isStationInContext(station, normalizedContext)) {
              resolvedStationId = candidateId;
            }
          }
        }
        setSelectedStationId(resolvedStationId);
        if (!normalizedContext) {
          setShowContextPicker(true);
        } else if (normalizedContext.kind !== 'station' && !resolvedStationId) {
          setShowStationPicker(true);
        }
        if (
          normalizedContext &&
          normalizedContext.kind !== 'station' &&
          storedStationId &&
          !resolvedStationId
        ) {
          persistSpecificStationId(null);
        }
        setError(null);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Sesion de trabajador expirada.';
        setError(message);
        navigate('/login');
      } finally {
        setLoading(false);
      }
    };
    bootstrap();
  }, [navigate]);

  useEffect(() => {
    if (!selectedStationId) {
      return;
    }
    updateWorkerSessionStation(selectedStationId).catch(() => undefined);
    loadSnapshot(selectedStationId);
  }, [loadSnapshot, selectedStationId, updateWorkerSessionStation]);

  useEffect(() => {
    if (!snapshot) {
      return;
    }
    if (snapshot.work_items.length === 0) {
      setSelectedWorkItemId(null);
      return;
    }
    if (!selectedWorkItemId) {
      if (snapshot.work_items.length === 1) {
        setSelectedWorkItemId(snapshot.work_items[0].id);
      }
      return;
    }
    const exists = snapshot.work_items.some((item) => item.id === selectedWorkItemId);
    if (exists) {
      return;
    }
    const lastSelected = lastSelectedWorkItemRef.current;
    if (lastSelected) {
      const fallback = snapshot.work_items.find((item) => {
        if (lastSelected.panel_unit_id) {
          return item.panel_unit_id === lastSelected.panel_unit_id;
        }
        if (
          lastSelected.panel_definition_id &&
          item.panel_definition_id === lastSelected.panel_definition_id &&
          item.work_unit_id === lastSelected.work_unit_id
        ) {
          return true;
        }
        return (
          item.work_unit_id === lastSelected.work_unit_id &&
          item.panel_unit_id === lastSelected.panel_unit_id
        );
      });
      if (fallback) {
        setSelectedWorkItemId(fallback.id);
        return;
      }
    }
    setSelectedWorkItemId(snapshot.work_items.length === 1 ? snapshot.work_items[0].id : null);
  }, [snapshot, selectedWorkItemId]);

  useEffect(() => {
    if (!worker || !idleTimeoutMs) {
      return;
    }
    const resetTimer = () => {
      if (idleTimerRef.current) {
        window.clearTimeout(idleTimerRef.current);
      }
      idleTimerRef.current = window.setTimeout(() => {
        handleLogout();
      }, idleTimeoutMs);
    };
    resetTimer();
    const events = ['click', 'keydown', 'mousemove', 'touchstart', 'scroll'];
    events.forEach((event) => window.addEventListener(event, resetTimer));
    return () => {
      if (idleTimerRef.current) {
        window.clearTimeout(idleTimerRef.current);
      }
      events.forEach((event) => window.removeEventListener(event, resetTimer));
    };
  }, [handleLogout, idleTimeoutMs, worker]);

  useEffect(() => {
    if (!worker || loading) {
      return;
    }
    void refreshActiveTaskTarget();
  }, [loading, refreshActiveTaskTarget, worker]);

  useEffect(() => {
    if (!worker || loading) {
      return;
    }
    void refreshFrequentTaskDefinitions();
  }, [loading, refreshFrequentTaskDefinitions, worker]);

  useEffect(() => {
    if (loading || !autoFocusTarget || !selectedStationId) {
      return;
    }
    const targetStationId = resolveAutoFocusStationId(autoFocusTarget);
    if (selectedStationId === targetStationId) {
      setShowAutoFocusWarningModal(false);
      setAutoFocusNotice(null);
      return;
    }
    const station = stations.find((item) => item.id === targetStationId) ?? null;
    setAutoFocusNotice(buildAutoFocusNotice(station, autoFocusTarget));
    if (activeModal === 'pause' || activeModal === 'comments') {
      setShowAutoFocusWarningModal(false);
      return;
    }
    setShowAutoFocusWarningModal(true);
  }, [activeModal, autoFocusTarget, loading, selectedStationId, stations]);

  useEffect(() => {
    if (autoFocusTarget) {
      return;
    }
    setShowAutoFocusWarningModal(false);
    setAutoFocusNotice(null);
  }, [autoFocusTarget]);

  useEffect(() => {
    if (!autoFocusTarget || !snapshot) {
      return;
    }
    const targetStationId = resolveAutoFocusStationId(autoFocusTarget);
    if (!targetStationId) {
      return;
    }
    if (selectedWorkItemId || selectedStationId !== targetStationId) {
      return;
    }
    const targetItem = snapshot.work_items.find((item) => {
      if (autoFocusTarget.panel_unit_id) {
        return item.panel_unit_id === autoFocusTarget.panel_unit_id;
      }
      return item.work_unit_id === autoFocusTarget.work_unit_id && item.panel_unit_id === null;
    });
    if (targetItem) {
      setSelectedWorkItemId(targetItem.id);
    }
  }, [autoFocusTarget, selectedStationId, selectedWorkItemId, snapshot]);

  const taskDefinitionIds = useMemo(() => {
    const ids = new Set<number>();
    snapshot?.work_items.forEach((item) => {
      item.tasks.forEach((task) => {
        ids.add(task.task_definition_id);
      });
      item.backlog_tasks.forEach((task) => {
        ids.add(task.task_definition_id);
      });
      item.other_tasks.forEach((task) => {
        ids.add(task.task_definition_id);
      });
    });
    return Array.from(ids);
  }, [snapshot]);

  useEffect(() => {
    if (taskDefinitionIds.length === 0) {
      return;
    }
    const missingIds = taskDefinitionIds.filter(
      (id) => regularCrewByTaskId[id] === undefined
    );
    if (missingIds.length === 0) {
      return;
    }
    let active = true;
    const loadRegularCrew = async () => {
      const results = await Promise.all(
        missingIds.map(async (id) => {
          try {
            const data = await apiRequest<TaskRegularCrewResponse>(
              `/api/task-definitions/${id}/regular-crew`
            );
            return { id, crew: data.worker_ids ?? [] };
          } catch {
            return { id, crew: [] };
          }
        })
      );
      if (!active) {
        return;
      }
      setRegularCrewByTaskId((prev) => {
        const next = { ...prev };
        results.forEach(({ id, crew }) => {
          next[id] = crew;
        });
        return next;
      });
    };
    loadRegularCrew();
    return () => {
      active = false;
    };
  }, [taskDefinitionIds, regularCrewByTaskId]);

  const ensureCrewWorkersLoaded = useCallback(async () => {
    if (crewWorkersLoadingRef.current || crewWorkers.length > 0) {
      return;
    }
    crewWorkersLoadingRef.current = true;
    try {
      const data = await apiRequest<Worker[]>('/api/workers');
      setCrewWorkers(data.filter((item) => item.active));
    } catch {
      setCrewWorkers([]);
    } finally {
      crewWorkersLoadingRef.current = false;
    }
  }, [crewWorkers.length]);

  useEffect(() => {
    if (!isPanelStation || !worker?.id || crewWorkers.length > 0 || !snapshot) {
      return;
    }
    if (quickCrewPrefetchAttemptedRef.current) {
      return;
    }
    const hasQuickCrewCandidate = snapshot.work_items.some((item) =>
      [...item.tasks, ...item.backlog_tasks, ...item.other_tasks].some((task) => {
        const regularCrew = regularCrewByTaskId[task.task_definition_id] ?? [];
        return (
          regularCrew.length >= 2 &&
          regularCrew.length <= 3 &&
          regularCrew.includes(worker.id)
        );
      })
    );
    if (!hasQuickCrewCandidate) {
      return;
    }
    quickCrewPrefetchAttemptedRef.current = true;
    void ensureCrewWorkersLoaded();
  }, [crewWorkers.length, ensureCrewWorkersLoaded, isPanelStation, regularCrewByTaskId, snapshot, worker?.id]);

  const crewWorkersById = useMemo(
    () => new Map(crewWorkers.map((crewWorker) => [crewWorker.id, crewWorker])),
    [crewWorkers]
  );

  const getQuickRegularCrewStart = useCallback(
    (task: StationTask) => {
      if (!isPanelStation || !worker?.id) {
        return null;
      }
      if (task.status !== 'NotStarted') {
        return null;
      }
      const regularCrew = regularCrewByTaskId[task.task_definition_id] ?? [];
      if (regularCrew.length < 2 || regularCrew.length > 3) {
        return null;
      }
      if (!regularCrew.includes(worker.id)) {
        return null;
      }
      const otherWorkerIds = regularCrew.filter((id) => id !== worker.id);
      if (otherWorkerIds.length < 1 || otherWorkerIds.length > 2) {
        return null;
      }
      const otherNames = otherWorkerIds
        .map((id) => crewWorkersById.get(id))
        .map((crewWorker) => (crewWorker ? firstNamePart(crewWorker.first_name) : ''))
        .filter(Boolean);
      if (otherNames.length !== otherWorkerIds.length) {
        return null;
      }
      return {
        label: `Iniciar con ${otherNames.join(' y ')}`,
        workerIds: Array.from(new Set([worker.id, ...otherWorkerIds])),
      };
    },
    [crewWorkersById, isPanelStation, regularCrewByTaskId, worker?.id]
  );

  const statusBadge = (status: string) => {
    if (status === 'NotStarted') {
      return null;
    }
    const styles: Record<string, string> = {
      NotStarted: 'bg-gray-100 text-gray-600 border-gray-200',
      InProgress: 'bg-blue-100 text-blue-700 border-blue-200',
      Paused: 'bg-amber-100 text-amber-700 border-amber-200',
      Completed: 'bg-emerald-100 text-emerald-700 border-emerald-200',
      Skipped: 'bg-slate-100 text-slate-600 border-slate-200',
      Planned: 'bg-slate-100 text-slate-600 border-slate-200',
    };
    const labels: Record<string, string> = {
      NotStarted: 'Pendiente',
      InProgress: 'En progreso',
      Paused: 'En pausa',
      Completed: 'Completada',
      Skipped: 'Omitida',
      Planned: 'Sin comenzar',
      Assembly: 'Armado',
    };
    return (
      <span
        className={`px-2 py-0.5 rounded-full text-xs font-bold uppercase border ${
          styles[status] ?? 'bg-gray-100 text-gray-600 border-gray-200'
        }`}
      >
        {labels[status] ?? status}
      </span>
    );
  };

  const renderWorkItemDetails = (item: StationWorkItem) => {
    const hasPanel = Boolean(item.panel_code);
    const reworkCount = qcReworkTasks.filter((rework) =>
      reworkBelongsToWorkItem(rework, item)
    ).length;
    return (
      <>
        <div className="flex items-center justify-between">
          <div className="text-sm font-bold uppercase tracking-wide text-gray-700">
            <span className="text-blue-600">{item.house_identifier}</span>
            <span className="mx-1 text-gray-400">-</span>
            <span className="text-emerald-600">M{item.module_number}</span>
          </div>
          <div className="flex items-center gap-1">
            {reworkCount > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border bg-amber-100 text-amber-700 border-amber-200">
                Retrabajo{reworkCount > 1 ? ` (${reworkCount})` : ''}
              </span>
            )}
            {statusBadge(item.status)}
          </div>
        </div>
        {hasPanel ? (
          <>
            <div className="mt-2 text-base font-semibold text-gray-900">
              {item.panel_code}
            </div>
            <div className="text-xs text-gray-600">{item.project_name}</div>
          </>
        ) : (
          <div className="mt-2 text-sm font-semibold text-gray-900">{item.project_name}</div>
        )}
        <div className="mt-1 text-xs text-gray-500">
          {item.house_type_name}
          {item.sub_type_name ? ` - ${item.sub_type_name}` : ''}
        </div>
        {item.conditions.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {item.conditions.map((condition) => (
              <span
                key={condition.id}
                className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800"
              >
                {condition.name}: {condition.values.map((value) => value.name).join(', ')}
              </span>
            ))}
          </div>
        )}
      </>
    );
  };

  const sortTasksForDisplay = (tasks: StationTask[]) => {
    return [...tasks].sort((a, b) => {
      const aCompleted = a.status === 'Completed';
      const bCompleted = b.status === 'Completed';
      if (aCompleted !== bCompleted) {
        return aCompleted ? 1 : -1;
      }
      return 0;
    });
  };

  const renderTaskCard = (
    task: StationTask,
    workItem: StationWorkItem,
    options?: { isFrequent?: boolean }
  ) => {
    const isFrequent = options?.isFrequent ?? false;
    const isCompleted = task.status === 'Completed';
    const workerParticipating = task.current_worker_participating ?? false;
    const dependencyBlocked = !isDependenciesSatisfied(task);
    const workerRestricted = !isWorkerAllowed(task, workerParticipating);
    const dependencyMessage = dependencyBlockedLabel(task);
    const workerMessage = workerRestrictionLabel(task);
    const joinConcurrencyBlocked = !canStartTask(task, task.task_instance_id);
    const startConcurrencyBlocked = !canStartTask(task);
    const joinBlocked = workerRestricted || joinConcurrencyBlocked;
    const startBlocked = dependencyBlocked || workerRestricted || startConcurrencyBlocked;
    const resumeBlocked = dependencyBlocked || workerRestricted || joinConcurrencyBlocked;
    const restrictionNote = [dependencyMessage || null, workerMessage || null]
      .filter(Boolean)
      .join(' - ');
    const startBlockTitle = buildBlockReason({
      dependencyMessage,
      workerMessage,
      concurrencyBlocked: startConcurrencyBlocked,
      concurrencyAction: 'starting',
    });
    const resumeBlockTitle = buildBlockReason({
      dependencyMessage,
      workerMessage,
      concurrencyBlocked: joinConcurrencyBlocked,
      concurrencyAction: 'resuming',
    });
    const joinBlockTitle = buildBlockReason({
      workerMessage,
      concurrencyBlocked: joinConcurrencyBlocked,
      concurrencyAction: 'joining',
    });
    const completeLabel = task.advance_trigger ? 'Terminar y avanzar' : 'Terminar';
    const quickRegularCrewStart = getQuickRegularCrewStart(task);
    const regularCrewSize = regularCrewByTaskId[task.task_definition_id]?.length ?? 0;
    const hideCrewButtonForPanelFullTeam =
      isPanelStation &&
      task.status !== 'NotStarted' &&
      (task.current_worker_participating ?? false) &&
      regularCrewSize >= 2 &&
      regularCrewSize <= 3 &&
      (task.active_participant_count ?? 0) >= regularCrewSize;
    const taskNameKey = buildTaskNameKey(task, workItem.id);
    const isTaskNameExpanded = expandedTaskNames.has(taskNameKey);
    return (
      <div
        key={task.task_definition_id}
        className={clsx(
          'rounded-xl border p-5 transition-all',
          isCompleted
            ? isFrequent
              ? 'border-blue-200 bg-blue-50/50 opacity-80'
              : 'border-gray-200 bg-gray-50/70 opacity-70'
            : task.status === 'InProgress'
            ? isFrequent
              ? 'border-blue-300 bg-blue-50/70'
              : 'border-blue-200 bg-blue-50/50'
            : task.status === 'Paused'
            ? isFrequent
              ? 'border-blue-200 bg-blue-50/60'
              : 'border-amber-200 bg-amber-50/50'
            : isFrequent
            ? 'border-blue-200 bg-blue-50/50'
            : 'border-gray-200 bg-white'
        )}
      >
        <div className="flex flex-col gap-5 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 md:flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => toggleTaskNameExpansion(taskNameKey)}
                title={task.name}
                aria-expanded={isTaskNameExpanded}
                className={clsx(
                  'min-w-0 flex-1 break-words text-left text-lg font-semibold text-gray-900',
                  isTaskNameExpanded
                    ? 'whitespace-normal'
                    : 'overflow-hidden [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2]'
                )}
              >
                {task.name}
              </button>
              <div className="shrink-0">{statusBadge(task.status)}</div>
              {task.advance_trigger && (
                <span className="shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border bg-slate-100 text-slate-600 border-slate-200">
                  Avanza estacion
                </span>
              )}
            </div>
            {restrictionNote &&
              (task.status === 'NotStarted' ||
                task.status === 'Paused' ||
                (!workerParticipating && task.status === 'InProgress')) && (
                <div className="mt-1 text-xs font-semibold text-rose-600">
                  {restrictionNote}
                </div>
              )}
            {task.notes && (
              <div className="mt-2 inline-flex items-center gap-2 rounded-md border border-gray-100 bg-white/70 px-2 py-1 text-xs text-gray-600">
                <MessageSquare className="h-3.5 w-3.5 text-blue-500" />
                <span className="truncate max-w-md">{task.notes}</span>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 md:shrink-0 md:flex-nowrap md:justify-end">
            {!isCompleted &&
              !hideCrewButtonForPanelFullTeam &&
              (regularCrewByTaskId[task.task_definition_id]?.length ?? 0) > 0 && (
                <button
                  onClick={() =>
                    quickRegularCrewStart
                      ? handleStart(task, workItem, quickRegularCrewStart.workerIds)
                      : handleCrewOpen(task, workItem)
                  }
                  className="inline-flex items-center gap-2.5 rounded-lg border border-gray-200 px-5 py-4 text-base font-semibold text-gray-500 hover:text-gray-700"
                >
                  <Users className="h-5 w-5" /> {quickRegularCrewStart?.label ?? 'Equipo'}
                </button>
              )}
            {task.status === 'InProgress' &&
              (workerParticipating ? (
                <>
                  <button
                    onClick={() => openModal('comments', task, workItem)}
                    className="inline-flex items-center gap-2.5 rounded-lg border border-gray-200 px-5 py-4 text-base font-semibold text-gray-600 hover:bg-gray-50"
                  >
                    <MessageSquare className="h-5 w-5" /> Nota
                  </button>
                  <button
                    onClick={() => openModal('pause', task, workItem)}
                    className="inline-flex items-center gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-5 py-4 text-base font-semibold text-amber-700 hover:bg-amber-100"
                  >
                    <Pause className="h-5 w-5" /> Pausa
                  </button>
                  {renderLeaveButton(task)}
                  <button
                    onClick={() => handleComplete(task)}
                    className="inline-flex items-center gap-2.5 rounded-lg bg-blue-600 px-6 py-4 text-base font-semibold text-white hover:bg-blue-700"
                  >
                    <CheckSquare className="h-5 w-5" /> {completeLabel}
                  </button>
                </>
              ) : (
                <button
                  onClick={() => handleJoin(task)}
                  disabled={joinBlocked || submitting}
                  title={joinBlocked ? joinBlockTitle : 'Unete a esta tarea para ayudar.'}
                  className={clsx(
                    'inline-flex items-center gap-2.5 rounded-lg px-6 py-4 text-base font-semibold text-white',
                    joinBlocked
                      ? 'bg-gray-400 cursor-not-allowed'
                      : 'bg-blue-600 hover:bg-blue-700'
                  )}
                >
                  <Users className="h-5 w-5" /> Unirse
                </button>
              ))}
            {task.status === 'Paused' &&
              (workerParticipating ? (
                <>
                  <button
                    onClick={() => handleResume(task)}
                    disabled={resumeBlocked || submitting}
                    title={resumeBlocked ? resumeBlockTitle : undefined}
                    className={clsx(
                      'inline-flex items-center gap-2.5 rounded-lg px-6 py-4 text-base font-semibold text-white',
                      resumeBlocked
                        ? 'bg-gray-400 cursor-not-allowed'
                        : 'bg-blue-600 hover:bg-blue-700'
                    )}
                  >
                    <Play className="h-5 w-5" /> Reanudar
                  </button>
                  {renderLeaveButton(task)}
                  <button
                    onClick={() => handleComplete(task)}
                    className="inline-flex items-center gap-2.5 rounded-lg border border-gray-200 px-5 py-4 text-base font-semibold text-gray-600 hover:bg-gray-50"
                  >
                    <CheckSquare className="h-5 w-5" /> {completeLabel}
                  </button>
                </>
              ) : (
                <button
                  onClick={() => handleJoin(task)}
                  disabled={joinBlocked || submitting}
                  title={joinBlocked ? joinBlockTitle : 'Unete a esta tarea para ayudar.'}
                  className={clsx(
                    'inline-flex items-center gap-2.5 rounded-lg px-6 py-4 text-base font-semibold text-white',
                    joinBlocked
                      ? 'bg-gray-400 cursor-not-allowed'
                      : 'bg-blue-600 hover:bg-blue-700'
                  )}
                >
                  <Users className="h-5 w-5" /> Unirse
                </button>
              ))}
            {task.status === 'NotStarted' && (
              <>
                {task.skippable && (
                  <button
                    onClick={() => openModal('skip', task, workItem)}
                    className="inline-flex items-center gap-2.5 rounded-lg border border-gray-200 px-5 py-4 text-base font-semibold text-gray-500 hover:bg-gray-50"
                  >
                    <FastForward className="h-5 w-5" /> Omitir
                  </button>
                )}
                <button
                  onClick={() => handleStart(task, workItem)}
                  disabled={startBlocked || submitting}
                  title={startBlocked ? startBlockTitle : undefined}
                  className={clsx(
                    'inline-flex items-center gap-2.5 rounded-lg px-6 py-4 text-base font-semibold text-white',
                    startBlocked
                      ? 'bg-gray-400 cursor-not-allowed'
                      : 'bg-gray-900 hover:bg-gray-800'
                  )}
                >
                  <Play className="h-5 w-5" /> Iniciar
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderLeaveButton = (task: StationTask) => (
    <button
      onClick={() => handleLeave(task)}
      disabled={submitting}
      title="Salir de la tarea sin terminarla"
      className="inline-flex items-center gap-2.5 rounded-lg border border-gray-200 px-5 py-4 text-base font-semibold text-gray-600 hover:bg-gray-50 disabled:opacity-50"
    >
      <LogOut className="h-5 w-5" /> Salir
    </button>
  );

  const renderReworkCard = (rework: StationQCReworkTask) => {
    const statusStyles: Record<string, string> = {
      Open: 'border-amber-200 bg-amber-50/50',
      InProgress: 'border-blue-200 bg-blue-50/50',
      Done: 'border-gray-200 bg-gray-50/70 opacity-70',
      Canceled: 'border-gray-200 bg-gray-50/70 opacity-70',
    };
    const isPaused = rework.task_status === 'Paused';
    const isActive = rework.task_status === 'InProgress';
    return (
      <div
        key={rework.id}
        className={clsx(
          'rounded-xl border p-4 transition-all',
          statusStyles[rework.status] ?? 'border-gray-200 bg-white'
        )}
      >
        <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-lg font-semibold text-gray-900">
                {formatReworkDisplayTitle(rework)}
              </h3>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border bg-amber-100 text-amber-700 border-amber-200">
                Retrabajo
              </span>
              {rework.panel_code && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border bg-emerald-50 text-emerald-700 border-emerald-200">
                  Panel {rework.panel_code}
                </span>
              )}
              <span
                className={clsx(
                  'px-2 py-0.5 rounded-full text-xs font-bold uppercase border',
                  reworkStatusClass(rework.status)
                )}
              >
                {formatReworkStatus(rework.status)}
              </span>
              {isPaused && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border bg-amber-100 text-amber-700 border-amber-200">
                  Pausado
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => openReworkDetails(rework)}
              className="group mt-2 block w-full rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
              aria-label={`Ver descripcion completa de retrabajo ${formatReworkDisplayTitle(
                rework
              )}`}
            >
              <span className="block overflow-hidden text-sm text-gray-700 [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:3] group-hover:text-gray-900">
                {rework.description}
              </span>
              <span className="mt-1 inline-flex text-xs font-semibold text-amber-700 group-hover:text-amber-800">
                Ver descripcion completa
              </span>
            </button>
            {rework.failure_modes.length > 0 && (
              <p className="mt-2 text-xs text-gray-600">
                <span className="font-semibold text-gray-700">Fallas:</span>{' '}
                {rework.failure_modes.join(', ')}
              </p>
            )}
            {rework.panel_left_line && rework.panel_code && (
              <p className="mt-2 text-xs font-semibold text-emerald-700">
                El panel {rework.panel_code} ya salio de la linea de paneles; el retrabajo se
                realiza junto al modulo.
              </p>
            )}
          </div>
          <div className="flex w-full flex-wrap items-center justify-end gap-2 md:w-auto md:flex-nowrap md:self-start md:pl-4">
            <button
              onClick={() => openReworkDetails(rework)}
              className="inline-flex items-center gap-2.5 rounded-lg border border-gray-200 px-5 py-3 text-base font-semibold text-gray-600 hover:bg-gray-50"
            >
              <MessageSquare className="h-5 w-5" /> Detalles
            </button>
            {rework.status === 'Open' && (
              <button
                onClick={() => handleReworkStart(rework)}
                className="inline-flex items-center gap-2.5 rounded-lg bg-amber-600 px-6 py-3 text-base font-semibold text-white hover:bg-amber-700"
                disabled={submitting}
              >
                <Play className="h-5 w-5" /> Iniciar
              </button>
            )}
            {rework.status === 'InProgress' && (
              <>
                {isPaused && (
                  <button
                    onClick={() => handleReworkStart(rework)}
                    className="inline-flex items-center gap-2.5 rounded-lg border border-blue-200 bg-blue-50 px-5 py-3 text-base font-semibold text-blue-700 hover:bg-blue-100"
                    disabled={submitting}
                  >
                    <Play className="h-5 w-5" /> Continuar
                  </button>
                )}
                {isActive && (
                  <button
                    onClick={() => handleReworkPause(rework)}
                    className="inline-flex items-center gap-2.5 rounded-lg border border-gray-200 px-5 py-3 text-base font-semibold text-gray-600 hover:bg-gray-50"
                    disabled={submitting}
                  >
                    <Pause className="h-5 w-5" /> Pausa
                  </button>
                )}
                <button
                  onClick={() => handleReworkComplete(rework)}
                  className="inline-flex items-center gap-2.5 rounded-lg bg-emerald-600 px-6 py-3 text-base font-semibold text-white hover:bg-emerald-700"
                  disabled={submitting}
                >
                  <CheckSquare className="h-5 w-5" /> Completar
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderWorkItemButton = (item: StationWorkItem, className: string) => (
    <button
      key={item.id}
      onClick={() => setSelectedWorkItemId(item.id)}
      className={clsx('w-full rounded-xl border px-4 py-3 text-left transition-all', className)}
    >
      {renderWorkItemDetails(item)}
    </button>
  );

  const openModal = (
    modal: 'pause' | 'skip' | 'comments' | 'crew',
    task: StationTask,
    workItem?: StationWorkItem | null
  ) => {
    setSelectedTask(task);
    setSelectedTaskWorkItem(workItem ?? null);
    setReasonText('');
    setReasonError(null);
    setCommentDraft(modal === 'comments' ? task.notes ?? '' : '');
    setCommentError(null);
    setActiveModal(modal);
  };

  const openActiveTaskCommandModal = (modal: 'pause' | 'comments') => {
    if (!activeTaskProxy) {
      return;
    }
    setShowAutoFocusWarningModal(false);
    openModal(modal, activeTaskProxy, null);
  };

  const closeModal = () => {
    setActiveModal(null);
    setSelectedTask(null);
    setSelectedTaskWorkItem(null);
    setSelectedRework(null);
    setSelectedReworkEvidence(null);
    setReworkImageZoom(1);
    setStartConfirmContext(null);
    setStartConfirmSeconds(0);
    setReasonText('');
    setReasonError(null);
    setCommentDraft('');
    setCommentError(null);
    setCrewSelection([]);
  };

  const openStartConfirm = (
    task: StationTask,
    workItem: StationWorkItem,
    workerIds: number[] | undefined,
    returnModal: 'crew' | null
  ) => {
    setSelectedTask(task);
    setSelectedTaskWorkItem(workItem);
    setStartConfirmContext({ task, workItem, workerIds, returnModal });
    setStartConfirmSeconds(5);
    setActiveModal('start_confirm');
  };

  const closeStartConfirm = () => {
    const returnModal = startConfirmContext?.returnModal ?? null;
    setStartConfirmContext(null);
    setStartConfirmSeconds(0);
    if (returnModal === 'crew') {
      setActiveModal('crew');
      return;
    }
    setActiveModal(null);
    setSelectedTask(null);
    setSelectedTaskWorkItem(null);
  };

  const openReworkDetails = (rework: StationQCReworkTask) => {
    setSelectedRework(rework);
    setSelectedReworkEvidence(null);
    setReworkImageZoom(1);
    setActiveModal('rework_details');
  };

  const openReworkEvidenceViewer = (item: { uri: string; mime_type: string | null }) => {
    setSelectedReworkEvidence(item);
    setReworkImageZoom(1);
  };

  const closeReworkImage = () => {
    setSelectedReworkEvidence(null);
    setReworkImageZoom(1);
  };

  const changeReworkImageZoom = (delta: number) => {
    setReworkImageZoom((prev) => Math.min(4, Math.max(1, Number((prev + delta).toFixed(2)))));
  };

  const handleContextModeSelect = (mode: StationPickerMode, context: StationContext | null) => {
    setStationPickerMode(mode);
    if (!context) {
      return;
    }
    setStationContext(context);
    persistStationContext(context);
    setSelectedStationId(null);
    setSelectedWorkItemId(null);
    setAutoFocusNotice(null);
    setShowAutoFocusWarningModal(false);
    persistSpecificStationId(null);
    setShowContextPicker(false);
    setShowStationPicker(true);
  };

  const handleConfigStationSelect = (stationId: number) => {
    const context: StationContext = { kind: 'station', stationId };
    setStationContext(context);
    persistStationContext(context);
    setStationPickerMode(modeFromContext(context));
    setSelectedStationId(stationId);
    setSelectedWorkItemId(null);
    setAutoFocusNotice(null);
    setShowAutoFocusWarningModal(false);
    persistSpecificStationId(stationId);
    setShowContextPicker(false);
    setShowStationPicker(false);
  };

  const handleSessionStationSelect = (stationId: number) => {
    setSelectedStationId(stationId);
    setSelectedWorkItemId(null);
    setAutoFocusNotice(null);
    setShowAutoFocusWarningModal(false);
    persistSpecificStationId(stationId);
    setShowStationPicker(false);
  };

  const handleBackFromActiveTaskWarning = useCallback(() => {
    navigate(-1);
  }, [navigate]);

  const handleStart = async (
    task: StationTask,
    workItem: StationWorkItem,
    workerIds?: number[],
    options?: { skipConfirm?: boolean; returnModal?: 'crew' | null }
  ) => {
    if (!selectedStationId) {
      return;
    }
    const dependencyBlocked = !isDependenciesSatisfied(task);
    const workerParticipating = task.current_worker_participating ?? false;
    const workerRestricted = !isWorkerAllowed(task, workerParticipating);
    const dependencyMessage = dependencyBlockedLabel(task);
    const workerMessage = workerRestrictionLabel(task);
    const concurrencyBlocked = !canStartTask(task, task.task_instance_id);
    if (dependencyBlocked || workerRestricted || concurrencyBlocked) {
      setError(
        buildBlockReason({
          dependencyMessage,
          workerMessage,
          concurrencyBlocked,
          concurrencyAction: 'starting',
        })
      );
      return;
    }
    if (!options?.skipConfirm && isModuleMoveTask(task)) {
      openStartConfirm(task, workItem, workerIds, options?.returnModal ?? null);
      return;
    }
    setSubmitting(true);
    try {
      await apiRequest('/api/worker-tasks/start', {
        method: 'POST',
        body: JSON.stringify({
          task_definition_id: task.task_definition_id,
          scope: task.scope,
          work_unit_id: workItem.work_unit_id,
          panel_unit_id: workItem.panel_unit_id,
          panel_definition_id: workItem.panel_unit_id ? null : workItem.panel_definition_id,
          station_id: selectedStationId,
          worker_ids: workerIds ?? undefined,
        }),
      });
      await refreshSnapshot();
      await refreshActiveTaskTarget();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No se pudo iniciar la tarea.';
      setError(message);
    } finally {
      setSubmitting(false);
      closeModal();
    }
  };

  const handlePause = async (reasonId?: number, customReason?: string) => {
    if (!selectedTask?.task_instance_id) {
      return;
    }
    setSubmitting(true);
    try {
      if (selectedTask.rework_task_id) {
        await apiRequest(`/api/qc/rework-tasks/${selectedTask.rework_task_id}/pause`, {
          method: 'POST',
          body: JSON.stringify({
            reason_id: reasonId ?? null,
            reason_text: customReason ?? null,
          }),
        });
      } else {
        await apiRequest('/api/worker-tasks/pause', {
          method: 'POST',
          body: JSON.stringify({
            task_instance_id: selectedTask.task_instance_id,
            reason_id: reasonId ?? null,
            reason_text: customReason ?? null,
          }),
        });
      }
      await refreshSnapshot();
      await refreshActiveTaskTarget();
      closeModal();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No se pudo pausar la tarea.';
      setReasonError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleResume = async (task: StationTask) => {
    if (!task.task_instance_id) {
      return;
    }
    const workerParticipating = task.current_worker_participating ?? false;
    const dependencyBlocked = !isDependenciesSatisfied(task);
    const workerRestricted = !isWorkerAllowed(task, workerParticipating);
    const dependencyMessage = dependencyBlockedLabel(task);
    const workerMessage = workerRestrictionLabel(task);
    const concurrencyBlocked = !canStartTask(task, task.task_instance_id);
    if (dependencyBlocked || workerRestricted || concurrencyBlocked) {
      setError(
        buildBlockReason({
          dependencyMessage,
          workerMessage,
          concurrencyBlocked,
          concurrencyAction: 'resuming',
        })
      );
      return;
    }
    setSubmitting(true);
    try {
      if (task.rework_task_id) {
        await apiRequest(`/api/qc/rework-tasks/${task.rework_task_id}/resume`, {
          method: 'POST',
        });
      } else {
        await apiRequest('/api/worker-tasks/resume', {
          method: 'POST',
          body: JSON.stringify({ task_instance_id: task.task_instance_id }),
        });
      }
      await refreshSnapshot();
      await refreshActiveTaskTarget();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No se pudo reanudar la tarea.';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleJoin = async (task: StationTask) => {
    if (!task.task_instance_id) {
      return;
    }
    const workerParticipating = task.current_worker_participating ?? false;
    const workerRestricted = !isWorkerAllowed(task, workerParticipating);
    const workerMessage = workerRestrictionLabel(task);
    const concurrencyBlocked = !canStartTask(task, task.task_instance_id);
    if (workerRestricted || concurrencyBlocked) {
      setError(
        buildBlockReason({
          workerMessage,
          concurrencyBlocked,
          concurrencyAction: 'joining',
        })
      );
      return;
    }
    setSubmitting(true);
    try {
      await apiRequest('/api/worker-tasks/join', {
        method: 'POST',
        body: JSON.stringify({ task_instance_id: task.task_instance_id }),
      });
      await refreshSnapshot();
      await refreshActiveTaskTarget();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No se pudo unir a la tarea.';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleLeave = async (task: StationTask) => {
    if (!task.task_instance_id) {
      return;
    }
    const participantCount = task.active_participant_count;
    const confirmation =
      participantCount === undefined
        ? 'Salir de la tarea? Si nadie mas participa, la tarea quedara en pausa.'
        : participantCount <= 1
        ? 'Eres el ultimo participante. Al salir, la tarea quedara en pausa. Salir de la tarea?'
        : 'Salir de la tarea? El resto del equipo seguira trabajando en ella.';
    if (!window.confirm(confirmation)) {
      return;
    }
    setSubmitting(true);
    try {
      await apiRequest('/api/worker-tasks/leave', {
        method: 'POST',
        body: JSON.stringify({ task_instance_id: task.task_instance_id }),
      });
      await refreshSnapshot();
      await refreshActiveTaskTarget();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No se pudo salir de la tarea.';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleComplete = async (task: StationTask) => {
    if (!task.task_instance_id) {
      return;
    }
    if (!selectedStationId) {
      setError('Selecciona una estacion antes de terminar la tarea.');
      return;
    }
    if (!task.current_worker_participating) {
      setError('Unete a la tarea antes de terminarla.');
      return;
    }
    setSubmitting(true);
    try {
      await apiRequest('/api/worker-tasks/complete', {
        method: 'POST',
        body: JSON.stringify({
          task_instance_id: task.task_instance_id,
          notes: null,
        }),
      });
      await refreshSnapshot();
      await refreshActiveTaskTarget();
      await refreshFrequentTaskDefinitions();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No se pudo completar la tarea.';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCompleteFromActiveTaskWarning = async (task: StationTask) => {
    if (!task.task_instance_id) {
      return;
    }
    if (!task.current_worker_participating) {
      setError('Unete a la tarea antes de terminarla.');
      return;
    }
    if (!autoFocusTargetStationId) {
      setError('No se pudo identificar la estacion de la tarea activa.');
      return;
    }
    if (task.rework_task_id) {
      // Rework completion reopens the QC check; it must not run normal task routing.
      setSubmitting(true);
      try {
        await apiRequest(`/api/qc/rework-tasks/${task.rework_task_id}/complete`, {
          method: 'POST',
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'No se pudo completar el rework.';
        setError(message);
        return;
      } finally {
        setSubmitting(false);
      }
      await refreshSnapshot();
      await refreshActiveTaskTarget();
      return;
    }
    const intendedStationId = selectedStationId;
    let switchedToTaskStation = false;
    setSubmitting(true);
    try {
      if (intendedStationId !== autoFocusTargetStationId) {
        await updateWorkerSessionStation(autoFocusTargetStationId);
        switchedToTaskStation = true;
      }
      await apiRequest('/api/worker-tasks/complete', {
        method: 'POST',
        body: JSON.stringify({
          task_instance_id: task.task_instance_id,
          notes: null,
        }),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No se pudo completar la tarea.';
      setError(message);
      return;
    } finally {
      if (
        switchedToTaskStation &&
        intendedStationId !== null &&
        intendedStationId !== autoFocusTargetStationId
      ) {
        try {
          await updateWorkerSessionStation(intendedStationId);
        } catch {
          // best effort restore; next station interaction will resync
        }
      }
      setSubmitting(false);
    }
    await refreshSnapshot();
    await refreshActiveTaskTarget();
    await refreshFrequentTaskDefinitions();
  };

  const handleReworkStart = async (rework: StationQCReworkTask) => {
    if (!worker?.id) {
      setError('Necesitas iniciar sesion para iniciar el rework.');
      return;
    }
    if (!selectedStationId) {
      setError('Selecciona una estacion antes de iniciar el rework.');
      return;
    }
    setSubmitting(true);
    try {
      await apiRequest(`/api/qc/rework-tasks/${rework.id}/start`, {
        method: 'POST',
        body: JSON.stringify({
          worker_ids: [worker.id],
          station_id: selectedStationId,
        }),
      });
      await refreshSnapshot();
      await refreshActiveTaskTarget();
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'No se pudo iniciar el rework.';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleReworkPause = async (rework: StationQCReworkTask) => {
    setSubmitting(true);
    try {
      await apiRequest(`/api/qc/rework-tasks/${rework.id}/pause`, {
        method: 'POST',
        body: JSON.stringify({ reason_id: null, reason_text: null }),
      });
      await refreshSnapshot();
      await refreshActiveTaskTarget();
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'No se pudo pausar el rework.';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleReworkComplete = async (rework: StationQCReworkTask) => {
    setSubmitting(true);
    try {
      await apiRequest(`/api/qc/rework-tasks/${rework.id}/complete`, {
        method: 'POST',
      });
      await refreshSnapshot();
      await refreshActiveTaskTarget();
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'No se pudo completar el rework.';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSkip = async (customReason?: string) => {
    if (!selectedTask || !selectedTaskWorkItem || !selectedStationId) {
      return;
    }
    setSubmitting(true);
    try {
      await apiRequest('/api/worker-tasks/skip', {
        method: 'POST',
        body: JSON.stringify({
          task_definition_id: selectedTask.task_definition_id,
          scope: selectedTask.scope,
          work_unit_id: selectedTaskWorkItem.work_unit_id,
          panel_unit_id: selectedTaskWorkItem.panel_unit_id,
          station_id: selectedStationId,
          reason_text: customReason ?? null,
        }),
      });
      await refreshSnapshot();
      await refreshActiveTaskTarget();
      closeModal();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No se pudo omitir la tarea.';
      setReasonError(message);
      return;
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveComment = async () => {
    if (!selectedTask?.task_instance_id) {
      return;
    }
    if (!commentDraft.trim()) {
      setCommentError('Agrega una nota antes de guardar.');
      return;
    }
    setSubmitting(true);
    try {
      await apiRequest('/api/worker-tasks/notes', {
        method: 'POST',
        body: JSON.stringify({
          task_instance_id: selectedTask.task_instance_id,
          notes: commentDraft.trim(),
        }),
      });
      await refreshSnapshot();
      await refreshActiveTaskTarget();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No se pudo guardar la nota.';
      setCommentError(message);
      return;
    } finally {
      setSubmitting(false);
    }
    closeModal();
  };

  const handleCrewOpen = async (task: StationTask, workItem: StationWorkItem) => {
    const regularCrew = regularCrewByTaskId[task.task_definition_id];
    if (!regularCrew || regularCrew.length === 0) {
      return;
    }
    openModal('crew', task, workItem);
    await ensureCrewWorkersLoaded();
    const baseSelection = new Set([worker?.id, ...regularCrew].filter(Boolean));
    setCrewSelection(Array.from(baseSelection) as number[]);
  };

  const ensureSelfInCrewSelection = useCallback(
    (ids: number[]) => {
      if (!worker?.id) {
        return ids;
      }
      return ids.includes(worker.id) ? ids : [worker.id, ...ids];
    },
    [worker?.id]
  );

  const crewGroups = useMemo(() => {
    const taskCrewIds = selectedTask
      ? regularCrewByTaskId[selectedTask.task_definition_id] ?? []
      : [];
    const regularCrewIdSet = new Set<number>(taskCrewIds);
    const stationAssignedIdSet = new Set<number>();

    if (selectedStationId) {
      crewWorkers.forEach((item) => {
        if (item.assigned_station_ids?.includes(selectedStationId)) {
          stationAssignedIdSet.add(item.id);
        }
      });
    }

    const normalizedQuery = normalizeQrValue(crewQuery);
    const matchesQuery = (item: Worker) => {
      if (!normalizedQuery) {
        return true;
      }
      const terms = normalizedQuery.split(' ').filter(Boolean);
      const haystack = normalizeQrValue(
        `${formatWorkerFullName(item)} ${formatWorkerDisplayName(item)}`
      );
      return terms.every((term) => haystack.includes(term));
    };

    const compare = (a: Worker, b: Worker) =>
      formatWorkerDisplayName(a).localeCompare(formatWorkerDisplayName(b));

    const regularCrew = crewWorkers
      .filter((item) => regularCrewIdSet.has(item.id))
      .filter(matchesQuery)
      .sort(compare);

    const stationAssigned = crewWorkers
      .filter((item) => !regularCrewIdSet.has(item.id))
      .filter((item) => stationAssignedIdSet.has(item.id))
      .filter(matchesQuery)
      .sort(compare);

    const others = crewWorkers
      .filter((item) => !regularCrewIdSet.has(item.id))
      .filter((item) => !stationAssignedIdSet.has(item.id))
      .filter(matchesQuery)
      .sort(compare);

    return { regularCrew, stationAssigned, others };
  }, [crewQuery, crewWorkers, regularCrewByTaskId, selectedStationId, selectedTask]);

  const crewBusyWorkerIdSet = useMemo(
    () => new Set(crewBusyWorkerIds),
    [crewBusyWorkerIds]
  );

  useEffect(() => {
    if (activeModal !== 'crew') {
      setCrewBusyWorkerIds([]);
      return;
    }
    if (!selectedTask || selectedTask.concurrent_allowed) {
      setCrewBusyWorkerIds([]);
      return;
    }
    if (crewWorkers.length === 0) {
      setCrewBusyWorkerIds([]);
      return;
    }
    let cancelled = false;
    const fetchBusyWorkers = async () => {
      try {
        const data = await apiRequest<{ worker_ids?: number[] }>(
          '/api/worker-tasks/busy-workers',
          {
            method: 'POST',
            body: JSON.stringify({
              worker_ids: crewWorkers.map((item) => item.id),
              exclude_task_instance_id: selectedTask.task_instance_id ?? null,
            }),
          }
        );
        if (cancelled) {
          return;
        }
        const busyIds = data.worker_ids ?? [];
        setCrewBusyWorkerIds(busyIds);
        if (busyIds.length > 0) {
          setCrewSelection((prev) => {
            const selfId = worker?.id;
            return prev.filter((id) => id === selfId || !busyIds.includes(id));
          });
        }
      } catch {
        if (!cancelled) {
          setCrewBusyWorkerIds([]);
        }
      }
    };
    fetchBusyWorkers();
    return () => {
      cancelled = true;
    };
  }, [activeModal, crewWorkers, selectedTask, worker?.id]);

  const toggleCrewWorker = (workerId: number) => {
    if (worker?.id && workerId === worker.id) {
      return;
    }
    if (
      selectedTask &&
      !selectedTask.concurrent_allowed &&
      crewBusyWorkerIdSet.has(workerId)
    ) {
      return;
    }
    setCrewSelection((prev) =>
      prev.includes(workerId) ? prev.filter((id) => id !== workerId) : [...prev, workerId]
    );
  };

  const crewStartDependencyBlocked = selectedTask
    ? !isDependenciesSatisfied(selectedTask)
    : false;
  const crewStartWorkerParticipating = selectedTask
    ? selectedTask.current_worker_participating ?? false
    : false;
  const crewStartWorkerRestricted = selectedTask
    ? !isWorkerAllowed(selectedTask, crewStartWorkerParticipating)
    : false;
  const crewStartConcurrencyBlocked = selectedTask
    ? !canStartTask(selectedTask, selectedTask.task_instance_id)
    : false;
  const crewStartDependencyMessage = selectedTask ? dependencyBlockedLabel(selectedTask) : '';
  const crewStartWorkerMessage = selectedTask ? workerRestrictionLabel(selectedTask) : '';
  const crewStartBlocked =
    crewStartDependencyBlocked || crewStartWorkerRestricted || crewStartConcurrencyBlocked;
  const crewStartBlockTitle = selectedTask
    ? buildBlockReason({
        dependencyMessage: crewStartDependencyMessage,
        workerMessage: crewStartWorkerMessage,
        concurrencyBlocked: crewStartConcurrencyBlocked,
        concurrencyAction: 'starting',
      })
    : '';
  const crewBusyCount =
    selectedTask && !selectedTask.concurrent_allowed ? crewBusyWorkerIds.length : 0;
  const sortedSelectedStationTasks = selectedWorkItem
    ? sortTasksForDisplay(selectedWorkItem.tasks)
    : [];
  const orderedSelectedStationTasks = [
    ...sortedSelectedStationTasks.filter((task) =>
      frequentTaskDefinitionIds.has(task.task_definition_id)
    ),
    ...sortedSelectedStationTasks.filter(
      (task) => !frequentTaskDefinitionIds.has(task.task_definition_id)
    ),
  ];

  if (loading) {
    return (
      <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-600">
        Cargando area de trabajo de estacion...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-4 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm md:flex-row md:items-center md:justify-between">
        <div>
          <p className="text-[11px] uppercase tracking-[0.3em] text-gray-500 font-medium">
            Area de Trabajo de Estacion
          </p>
          <h1 className="text-2xl font-display text-gray-900">
            {selectedStation ? selectedStation.name : 'Estacion sin asignar'}
          </h1>
          <p className="mt-1 text-sm text-gray-500">
            {selectedStation
              ? `${formatStationRoleLabel(selectedStation.role)}${
                  selectedStation.line_type ? ` - Línea ${selectedStation.line_type}` : ''
                }`
              : 'Selecciona una estacion para comenzar.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 rounded-full border border-gray-200 bg-gray-50 px-3 py-2 text-sm font-semibold text-gray-700">
            <span>
              {worker ? formatWorkerDisplayName(worker) : 'Trabajador'}
            </span>
            <button
              onClick={handleLogout}
              className="ml-2 inline-flex items-center gap-1 text-xs font-semibold text-gray-500 hover:text-gray-700"
            >
              <ArrowLeft className="h-4 w-4" /> Concluir
            </button>
          </div>
          {!selectedStationId && (
            <button
              onClick={() => {
                setStationPickerMode(modeFromContext(stationContext));
                setShowContextPicker(true);
              }}
              className="inline-flex items-center gap-2 rounded-full border border-gray-200 bg-white px-4 py-2 text-sm font-semibold text-gray-600 hover:bg-gray-50"
            >
              Configurar estacion
            </button>
          )}
          <button
            className="relative inline-flex items-center gap-2 rounded-full border border-gray-200 bg-white px-4 py-2 text-sm font-semibold text-gray-600"
            disabled
          >
            <Bell className="h-4 w-4" /> QC
            {qcNotificationCount > 0 && (
              <>
                <span className="absolute -top-1 -right-1 h-3 w-3 rounded-full bg-rose-500" />
                <span className="absolute -top-2 -right-3 min-w-[16px] rounded-full bg-rose-500 px-1 text-[10px] font-semibold text-white">
                  {qcNotificationCount}
                </span>
              </>
            )}
          </button>
        </div>
      </header>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[320px,1fr]">
        <aside className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-700">Lista de trabajo</h2>
            <div className="flex items-center gap-4">
              {isFramingWorker && (
                <button
                  onClick={() => setReprintOpen(true)}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-blue-600 hover:text-blue-800"
                >
                  <Printer className="h-3.5 w-3.5" aria-hidden="true" /> Reimprimir
                </button>
              )}
              <button
                onClick={refreshSnapshot}
                className="text-xs font-semibold text-blue-600 hover:text-blue-800"
              >
                Actualizar
              </button>
            </div>
          </div>
          <div className="mt-4 space-y-3">
            {snapshotLoading && (
              <div className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500">
                Cargando cola de estacion...
              </div>
            )}
            {workItems.length === 0 ? (
              <div className="rounded-md border border-dashed border-gray-200 bg-gray-50 px-3 py-4 text-xs text-gray-500">
                Aun no hay trabajo asignado a esta estacion.
              </div>
            ) : (
              <>
                {isW1 && recommendedItem && (
                  <div className="space-y-2">
                    <p className="text-[11px] uppercase tracking-[0.3em] text-blue-500 font-semibold">
                      Siguiente panel planeado
                    </p>
                    {renderWorkItemButton(
                      recommendedItem,
                      selectedWorkItemId === recommendedItem.id
                        ? 'border-blue-500 bg-blue-50/70 shadow-sm'
                        : 'border-blue-200 bg-blue-50/40 hover:bg-blue-50'
                    )}
                  </div>
                )}
                {isW1 && inProgressItems.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11px] uppercase tracking-[0.3em] text-gray-400 font-semibold">
                      Paneles en progreso
                    </p>
                    {inProgressItems.map((item) =>
                      renderWorkItemButton(
                        item,
                        selectedWorkItemId === item.id
                          ? 'border-blue-500 bg-blue-50/70 shadow-sm'
                          : 'border-gray-200 hover:bg-gray-50'
                      )
                    )}
                  </div>
                )}
                {isW1 && plannedItems.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11px] uppercase tracking-[0.3em] text-gray-400 font-semibold">
                      Paneles disponibles para iniciar
                    </p>
                    {plannedTotalCount > plannedItems.length && (
                      <p className="text-[11px] text-gray-400">
                        Mostrando siguientes {plannedItems.length} paneles.
                      </p>
                    )}
                    {plannedItems.map((item) =>
                      renderWorkItemButton(
                        item,
                        selectedWorkItemId === item.id
                          ? 'border-blue-500 bg-blue-50/70 shadow-sm'
                          : 'border-gray-200 hover:bg-gray-50'
                      )
                    )}
                  </div>
                )}
                {isW1 && otherItems.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11px] uppercase tracking-[0.3em] text-gray-400 font-semibold">
                      Otros elementos
                    </p>
                    {otherItems.map((item) =>
                      renderWorkItemButton(
                        item,
                        selectedWorkItemId === item.id
                          ? 'border-blue-500 bg-blue-50/70 shadow-sm'
                          : 'border-gray-200 hover:bg-gray-50'
                      )
                    )}
                  </div>
                )}
                {!isW1 &&
                  workItems.map((item) =>
                    renderWorkItemButton(
                      item,
                      selectedWorkItemId === item.id
                        ? 'border-blue-500 bg-blue-50/70 shadow-sm'
                        : 'border-gray-200 hover:bg-gray-50'
                    )
                  )}
              </>
            )}
          </div>
        </aside>

        <section className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          {!selectedWorkItem ? (
            <div className="rounded-xl border border-dashed border-gray-200 bg-gray-50 px-4 py-6 text-sm text-gray-500">
              Selecciona un elemento de trabajo para ver tareas.
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-xl font-semibold text-gray-900">Tareas de la estacion</h2>
                  {selectedWorkItem.panel_code && (
                    <div className="mt-1 text-lg font-semibold text-gray-900">
                      {selectedWorkItem.panel_code}
                    </div>
                  )}
                  <p className="text-sm text-gray-500">
                    {selectedWorkItem.project_name} - {selectedWorkItem.house_identifier} -
                    Modulo {selectedWorkItem.module_number}
                  </p>
                  {selectedWorkItem.conditions.length > 0 && (
                    <div className="mt-3">
                      <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-amber-700">
                        Condiciones del modulo
                      </p>
                      <div className="mt-1.5 flex flex-wrap gap-2">
                        {selectedWorkItem.conditions.map((condition) => (
                          <span
                            key={condition.id}
                            className="rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-900"
                          >
                            <span className="text-amber-700">{condition.name}:</span>{' '}
                            {condition.values.map((value) => value.name).join(', ')}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                {isFramingWorker && selectedWorkItem.panel_definition_id && (
                  <button aria-label="Imprimir etiqueta" title="Imprimir etiqueta" className="flex h-12 w-12 items-center justify-center rounded-full bg-blue-700 text-white hover:bg-blue-800"
                    onClick={() => setLabelTarget({ work_unit_id: selectedWorkItem.work_unit_id, panel_definition_id: selectedWorkItem.panel_definition_id! })}>
                    <Printer size={24} aria-hidden="true" />
                  </button>
                )}
                {!isMagazineStation && selectedWorkItem.other_tasks.length > 0 && (
                  <button
                    onClick={() => setActiveModal('other_tasks')}
                    className="rounded-full border border-gray-200 px-5 py-3 text-base font-semibold text-gray-600 hover:bg-gray-50"
                  >
                    Otras tareas ({selectedWorkItem.other_tasks.length})
                  </button>
                )}
              </div>

              {selectedReworkTasks.length > 0 && (
                <div className="space-y-3">
                  {selectedReworkTasks.map((rework) => renderReworkCard(rework))}
                </div>
              )}
              {selectedWorkItem.tasks.length === 0 &&
              selectedWorkItem.backlog_tasks.length === 0 &&
              (!isMagazineStation || selectedWorkItem.other_tasks.length === 0) ? (
                selectedReworkTasks.length === 0 && (
                  <div className="rounded-xl border border-dashed border-gray-200 bg-gray-50 px-4 py-6 text-sm text-gray-500">
                    No hay tareas de estacion asignadas para este elemento.
                  </div>
                )
              ) : (
                <div className="space-y-6">
                  {selectedWorkItem.tasks.length > 0 && (
                    <div className="space-y-3">
                      {orderedSelectedStationTasks.map((task) =>
                        renderTaskCard(task, selectedWorkItem, {
                          isFrequent: frequentTaskDefinitionIds.has(task.task_definition_id),
                        })
                      )}
                    </div>
                  )}
                  {isMagazineStation && selectedWorkItem.other_tasks.length > 0 && (
                    <div className="space-y-3 rounded-xl border border-gray-200 bg-white p-3">
                      <p className="text-[11px] uppercase tracking-[0.3em] text-gray-400 font-semibold">
                        Otras tareas
                      </p>
                      {sortTasksForDisplay(selectedWorkItem.other_tasks).map((task) =>
                        renderTaskCard(task, selectedWorkItem)
                      )}
                    </div>
                  )}
                  {selectedWorkItem.backlog_tasks.length > 0 && (
                    <div className="space-y-3 rounded-xl border border-amber-100 bg-amber-50/40 p-3">
                      <p className="text-[11px] uppercase tracking-[0.3em] text-gray-400 font-semibold">
                        Pendientes de estaciones previas
                      </p>
                      {sortTasksForDisplay(selectedWorkItem.backlog_tasks).map((task) =>
                        renderTaskCard(task, selectedWorkItem)
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {showContextPicker && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-gray-900/40"
            onClick={
              contextSelectionRequired ? undefined : () => setShowContextPicker(false)
            }
          />
          <div className="relative w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
            {!contextSelectionRequired && (
              <button
                onClick={() => setShowContextPicker(false)}
                className="absolute right-4 top-4 text-gray-400 hover:text-gray-600"
              >
                <X className="h-5 w-5" />
              </button>
            )}
            <h3 className="text-lg font-semibold text-gray-900">Contexto de estacion</h3>
            <p className="mt-2 text-sm text-gray-500">
              Define la estación del tablet.
            </p>
            <div className="mt-4 space-y-4 max-h-[70vh] overflow-y-auto">
              <div className="space-y-2">
	                {contextOptions.map((option) => {
	                  const isActive =
	                    option.mode.kind === stationPickerMode.kind &&
	                    (option.mode.kind !== 'assembly_sequence' ||
	                      (stationPickerMode.kind === 'assembly_sequence' &&
	                        option.mode.sequenceOrder === stationPickerMode.sequenceOrder));
	                  const key =
	                    option.mode.kind === 'assembly_sequence'
	                      ? `assembly-${option.mode.sequenceOrder}`
	                      : option.label;
                  return (
                    <button
                      key={key}
                      onClick={() => handleContextModeSelect(option.mode, option.context)}
                      className={clsx(
                        'w-full rounded-lg border px-4 py-3 text-left transition-colors',
                        isActive
                          ? 'border-blue-500 bg-blue-50'
                          : 'border-gray-200 hover:border-blue-400 hover:bg-blue-50'
                      )}
                    >
                      <div className="font-semibold text-gray-900">{option.label}</div>
                    </button>
                  );
                })}
              </div>
              {stationPickerMode.kind === 'station_list' ? (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider">
                    Estaciones
                  </p>
                  {stationPickerStations.map((station) => (
                    <button
                      key={station.id}
                      onClick={() => handleConfigStationSelect(station.id)}
                      className={clsx(
                        'w-full rounded-lg border px-4 py-3 text-left transition-colors',
                        selectedStationId === station.id
                          ? 'border-blue-500 bg-blue-50'
                          : 'border-gray-200 hover:border-blue-400 hover:bg-blue-50'
                      )}
                    >
                      <div className="font-semibold text-gray-900">{station.name}</div>
                      <div className="text-xs text-gray-500">
                        {formatStationRoleLabel(station.role)}
                        {station.line_type ? ` - Línea ${station.line_type}` : ''}
                      </div>
                    </button>
                  ))}
                  {stationPickerStations.length === 0 && (
                    <div className="rounded-md border border-dashed border-gray-200 px-3 py-2 text-xs text-gray-500">
                      No hay estaciones disponibles para este contexto.
                    </div>
                  )}
                </div>
              ) : (
                <div className="rounded-md border border-dashed border-gray-200 px-3 py-2 text-xs text-gray-500">
                  La seleccion de estacion ocurre despues de elegir el contexto.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {showStationPicker && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-gray-900/40"
            onClick={
              stationSelectionRequired ? undefined : () => setShowStationPicker(false)
            }
          />
          <div className="relative w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
            {!stationSelectionRequired && (
              <button
                onClick={() => setShowStationPicker(false)}
                className="absolute right-4 top-4 text-gray-400 hover:text-gray-600"
              >
                <X className="h-5 w-5" />
              </button>
            )}
            <h3 className="text-lg font-semibold text-gray-900">Seleccionar estacion</h3>
            <p className="mt-2 text-sm text-gray-500">
              Elige la estacion para esta sesion.
            </p>
            <div className="mt-4 space-y-2 max-h-[60vh] overflow-y-auto">
              {sessionStations.map((station) => (
                <button
                  key={station.id}
                  onClick={() => handleSessionStationSelect(station.id)}
                  className="w-full rounded-lg border border-gray-200 px-4 py-3 text-left hover:border-blue-400 hover:bg-blue-50"
                >
                  <div className="font-semibold text-gray-900">{station.name}</div>
                  <div className="text-xs text-gray-500">
                    {formatStationRoleLabel(station.role)}
                    {station.line_type ? ` - Línea ${station.line_type}` : ''}
                  </div>
                </button>
              ))}
              {sessionStations.length === 0 && (
                <div className="rounded-md border border-dashed border-gray-200 px-3 py-2 text-xs text-gray-500">
                  No hay estaciones disponibles para este contexto.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {labelTarget && <PanelLabelDialog target={labelTarget} onClose={() => setLabelTarget(null)} />}
      {reprintOpen && <PanelReprintDialog onClose={() => setReprintOpen(false)} />}
      {activeModal === 'pause' && selectedTask && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-gray-900/40" onClick={closeModal} />
          <div className="relative w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
            <button onClick={closeModal} className="absolute right-4 top-4 text-gray-400">
              <X className="h-5 w-5" />
            </button>
            <h3 className="text-lg font-semibold text-gray-900">Pausar tarea</h3>
            <p className="mt-1 text-sm text-gray-500">Selecciona un motivo para pausar esta tarea.</p>
            {reasonError && (
              <div className="mt-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {reasonError}
              </div>
            )}
            <div className="mt-4 max-h-[40vh] space-y-2 overflow-y-auto pr-1">
              {pauseReasons.map((reason) => (
                <button
                  key={reason.id}
                  onClick={() => handlePause(reason.id)}
                  className="w-full rounded-xl border border-gray-200 px-4 py-3 text-left text-sm font-semibold text-gray-700 hover:border-amber-400 hover:bg-amber-50"
                >
                  {reason.name}
                </button>
              ))}
            </div>
            <div className="mt-4">
              <label className="text-xs font-semibold text-gray-500">Motivo personalizado</label>
              <input
                type="text"
                className="mt-2 w-full rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm focus:border-blue-500 focus:outline-none"
                value={reasonText}
                onChange={(event) => setReasonText(event.target.value)}
                placeholder="Agrega un motivo personalizado"
              />
            </div>
            <div className="mt-6 flex gap-3">
              <button
                onClick={closeModal}
                className="flex-1 rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm font-semibold text-gray-600"
              >
                Cancelar
              </button>
              <button
                onClick={() => {
                  const trimmed = reasonText.trim();
                  if (!trimmed) {
                    setReasonError('Se requiere un motivo.');
                    return;
                  }
                  handlePause(undefined, trimmed);
                }}
                className="flex-1 rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-white hover:bg-amber-600"
                disabled={submitting}
              >
                Pausar tarea
              </button>
            </div>
          </div>
        </div>
      )}

      {activeModal === 'skip' && selectedTask && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-gray-900/40" onClick={closeModal} />
          <div className="relative w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
            <button onClick={closeModal} className="absolute right-4 top-4 text-gray-400">
              <X className="h-5 w-5" />
            </button>
            <h3 className="text-lg font-semibold text-gray-900">Omitir tarea</h3>
            <p className="mt-1 text-sm text-gray-500">Proporciona un motivo para omitir esta tarea.</p>
            {reasonError && (
              <div className="mt-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {reasonError}
              </div>
            )}
            <div className="mt-4 max-h-[40vh] space-y-2 overflow-y-auto pr-1">
              {pauseReasons.map((reason) => (
                <button
                  key={reason.id}
                  onClick={() => handleSkip(reason.name)}
                  className="w-full rounded-xl border border-gray-200 px-4 py-3 text-left text-sm font-semibold text-gray-700 hover:border-blue-400 hover:bg-blue-50"
                >
                  {reason.name}
                </button>
              ))}
            </div>
            <div className="mt-4">
              <label className="text-xs font-semibold text-gray-500">Motivo personalizado</label>
              <input
                type="text"
                className="mt-2 w-full rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm focus:border-blue-500 focus:outline-none"
                value={reasonText}
                onChange={(event) => setReasonText(event.target.value)}
                placeholder="Agrega un motivo personalizado"
              />
            </div>
            <div className="mt-6 flex gap-3">
              <button
                onClick={closeModal}
                className="flex-1 rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm font-semibold text-gray-600"
              >
                Cancelar
              </button>
              <button
                onClick={() => {
                  const trimmed = reasonText.trim();
                  if (!trimmed) {
                    setReasonError('Se requiere un motivo.');
                    return;
                  }
                  handleSkip(trimmed);
                }}
                className="flex-1 rounded-xl bg-gray-900 px-4 py-3 text-sm font-semibold text-white hover:bg-gray-800"
                disabled={submitting}
              >
                Omitir tarea
              </button>
            </div>
          </div>
        </div>
      )}

      {activeModal === 'comments' && selectedTask && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-gray-900/40" onClick={closeModal} />
          <div className="relative w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
            <button onClick={closeModal} className="absolute right-4 top-4 text-gray-400">
              <X className="h-5 w-5" />
            </button>
            <h3 className="text-lg font-semibold text-gray-900">Notas de tarea</h3>
            <p className="mt-1 text-sm text-gray-500">Agrega notas u observaciones para esta tarea.</p>
            {commentError && (
              <div className="mt-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {commentError}
              </div>
            )}
            {commentTemplates.length > 0 && (
              <div
                className={clsx(
                  'mt-4 grid gap-2',
                  hasLongCommentTemplateList ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'
                )}
              >
                {commentTemplates.map((template) => (
                  <button
                    key={template.id}
                    onClick={() => setCommentDraft(template.text)}
                    className="w-full rounded-xl border border-gray-200 px-4 py-3 text-left text-sm font-semibold text-gray-700 hover:border-blue-400 hover:bg-blue-50"
                  >
                    {template.text}
                  </button>
                ))}
              </div>
            )}
            <textarea
              className="mt-4 w-full h-32 rounded-xl border border-gray-200 bg-gray-50 p-4 text-sm focus:border-blue-500 focus:outline-none"
              placeholder="Escribe una nota"
              value={commentDraft}
              onChange={(event) => setCommentDraft(event.target.value)}
            />
            <div className="mt-6 flex gap-3">
              <button
                onClick={closeModal}
                className="flex-1 rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm font-semibold text-gray-600"
              >
                Cancelar
              </button>
              <button
                onClick={handleSaveComment}
                className="flex-1 rounded-xl bg-gray-900 px-4 py-3 text-sm font-semibold text-white hover:bg-gray-800"
                disabled={submitting}
              >
                Guardar nota
              </button>
            </div>
          </div>
        </div>
      )}

      {activeModal === 'crew' && selectedTask && selectedTaskWorkItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-gray-900/40" onClick={closeModal} />
          <div className="relative w-full max-w-xl rounded-2xl bg-white p-6 shadow-xl">
            <button onClick={closeModal} className="absolute right-4 top-4 text-gray-400">
              <X className="h-5 w-5" />
            </button>
            <h3 className="text-lg font-semibold text-gray-900">Seleccion de equipo</h3>
            <p className="mt-1 text-sm text-gray-500">Elige companeros para iniciar juntos.</p>
            {crewStartBlocked && (
              <div className="mt-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {crewStartBlockTitle}
              </div>
            )}
            {crewBusyCount > 0 && (
              <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                Hay trabajadores con otra tarea activa. No se pueden agregar al equipo.
              </div>
            )}
            <input
              className="mt-4 w-full rounded-xl border border-gray-200 bg-gray-50 px-4 py-2 text-sm focus:border-blue-500 focus:outline-none"
              placeholder="Buscar trabajadores"
              value={crewQuery}
              onChange={(event) => setCrewQuery(event.target.value)}
            />
            <div className="mt-4 max-h-60 overflow-y-auto space-y-4">
              {crewGroups.regularCrew.length > 0 && (
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                    Equipo regular
                  </p>
                  <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {crewGroups.regularCrew.map((crewWorker) => {
                      const crewWorkerBusy =
                        !selectedTask.concurrent_allowed &&
                        crewBusyWorkerIdSet.has(crewWorker.id);
                      const crewWorkerIsSelf = crewWorker.id === worker?.id;
                      return (
                        <label
                          key={crewWorker.id}
                          className={clsx(
                            'flex items-center gap-3 rounded-xl border px-3 py-2 text-sm font-semibold',
                            crewWorkerBusy
                              ? 'cursor-not-allowed border-rose-200 bg-rose-50/50 text-rose-700'
                              : 'border-blue-100 bg-blue-50/40 text-gray-700 hover:border-blue-200'
                          )}
                          title={
                            crewWorkerIsSelf
                              ? 'Siempre incluido.'
                              : crewWorkerBusy
                              ? 'Trabajador ocupado en otra tarea activa.'
                              : undefined
                          }
                        >
                          <input
                            type="checkbox"
                            className="h-4 w-4 rounded border-gray-300 text-blue-600"
                            checked={crewSelection.includes(crewWorker.id)}
                            onChange={() => toggleCrewWorker(crewWorker.id)}
                            disabled={crewWorkerBusy || crewWorkerIsSelf}
                          />
                          <span className="flex-1">{formatWorkerDisplayName(crewWorker)}</span>
                          {crewWorkerBusy && (
                            <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-rose-600">
                              Ocupado
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {crewGroups.stationAssigned.length > 0 && (
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                    Asignados a la estacion
                  </p>
                  <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {crewGroups.stationAssigned.map((crewWorker) => {
                      const crewWorkerBusy =
                        !selectedTask.concurrent_allowed &&
                        crewBusyWorkerIdSet.has(crewWorker.id);
                      const crewWorkerIsSelf = crewWorker.id === worker?.id;
                      return (
                        <label
                          key={crewWorker.id}
                          className={clsx(
                            'flex items-center gap-3 rounded-xl border px-3 py-2 text-sm font-semibold',
                            crewWorkerBusy
                              ? 'cursor-not-allowed border-rose-200 bg-rose-50/50 text-rose-700'
                              : 'border-gray-200 text-gray-700 hover:border-blue-200'
                          )}
                          title={
                            crewWorkerIsSelf
                              ? 'Siempre incluido.'
                              : crewWorkerBusy
                              ? 'Trabajador ocupado en otra tarea activa.'
                              : undefined
                          }
                        >
                          <input
                            type="checkbox"
                            className="h-4 w-4 rounded border-gray-300 text-blue-600"
                            checked={crewSelection.includes(crewWorker.id)}
                            onChange={() => toggleCrewWorker(crewWorker.id)}
                            disabled={crewWorkerBusy || crewWorkerIsSelf}
                          />
                          <span className="flex-1">{formatWorkerDisplayName(crewWorker)}</span>
                          {crewWorkerBusy && (
                            <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-rose-600">
                              Ocupado
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {crewGroups.others.length > 0 && (
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                    Otros trabajadores
                  </p>
                  <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {crewGroups.others.map((crewWorker) => {
                      const crewWorkerBusy =
                        !selectedTask.concurrent_allowed &&
                        crewBusyWorkerIdSet.has(crewWorker.id);
                      const crewWorkerIsSelf = crewWorker.id === worker?.id;
                      return (
                        <label
                          key={crewWorker.id}
                          className={clsx(
                            'flex items-center gap-3 rounded-xl border px-3 py-2 text-sm font-semibold',
                            crewWorkerBusy
                              ? 'cursor-not-allowed border-rose-200 bg-rose-50/50 text-rose-700'
                              : 'border-gray-200 text-gray-700 hover:border-blue-200'
                          )}
                          title={
                            crewWorkerIsSelf
                              ? 'Siempre incluido.'
                              : crewWorkerBusy
                              ? 'Trabajador ocupado en otra tarea activa.'
                              : undefined
                          }
                        >
                          <input
                            type="checkbox"
                            className="h-4 w-4 rounded border-gray-300 text-blue-600"
                            checked={crewSelection.includes(crewWorker.id)}
                            onChange={() => toggleCrewWorker(crewWorker.id)}
                            disabled={crewWorkerBusy || crewWorkerIsSelf}
                          />
                          <span className="flex-1">{formatWorkerDisplayName(crewWorker)}</span>
                          {crewWorkerBusy && (
                            <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-rose-600">
                              Ocupado
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {crewGroups.regularCrew.length === 0 &&
                crewGroups.stationAssigned.length === 0 &&
                crewGroups.others.length === 0 && (
                  <div className="text-sm text-gray-500">No se encontraron trabajadores.</div>
                )}
            </div>
            <div className="mt-6 flex gap-3">
              <button
                onClick={closeModal}
                className="flex-1 rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm font-semibold text-gray-600"
              >
                Cancelar
              </button>
              <button
                onClick={() =>
                  handleStart(
                    selectedTask,
                    selectedTaskWorkItem,
                    ensureSelfInCrewSelection(crewSelection),
                    {
                    returnModal: 'crew',
                  }
                  )
                }
                className={clsx(
                  'flex-1 rounded-xl px-4 py-3 text-sm font-semibold text-white',
                  crewStartBlocked
                    ? 'bg-gray-400 cursor-not-allowed'
                    : 'bg-gray-900 hover:bg-gray-800'
                )}
                disabled={crewStartBlocked || submitting}
                title={crewStartBlocked ? crewStartBlockTitle : undefined}
              >
                Iniciar con equipo
              </button>
            </div>
          </div>
        </div>
      )}

      {activeModal === 'start_confirm' && startConfirmContext && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-gray-900/70" onClick={closeStartConfirm} />
          <div className="relative w-full max-w-md rounded-2xl border-2 border-amber-400 bg-amber-50 p-6 shadow-2xl">
            <button
              onClick={closeStartConfirm}
              className="absolute right-4 top-4 text-gray-400 hover:text-gray-600"
            >
              <X className="h-5 w-5" />
            </button>
            <div className="flex items-center justify-center gap-3 text-amber-700">
              <AlertTriangle className="h-8 w-8" />
              <h3 className="text-xl font-bold">ATENCION</h3>
              <AlertTriangle className="h-8 w-8" />
            </div>
            <p className="mt-4 text-center text-lg font-semibold text-amber-900">
              Esta tarea MUEVE el modulo
            </p>
            <div className="mt-4 rounded-xl border border-amber-300 bg-white px-4 py-4">
              <div className="text-center">
                <p className="text-xs uppercase tracking-wider text-gray-500">
                  {startConfirmContext.workItem.project_name}
                </p>
                <p className="mt-1 text-xl font-bold text-gray-900">
                  {startConfirmContext.workItem.house_identifier} - M{startConfirmContext.workItem.module_number}
                </p>
                {selectedStation?.line_type && (
                  <p className="mt-1 text-sm font-medium text-amber-700">
                    Línea {selectedStation.line_type}
                  </p>
                )}
              </div>
              <div className="mt-3 border-t border-gray-100 pt-3">
                <p className="text-sm font-semibold text-gray-700">
                  {startConfirmContext.task.name}
                </p>
                {startConfirmContext.workItem.panel_code && (
                  <p className="mt-1 text-xs text-gray-500">
                    Panel {startConfirmContext.workItem.panel_code}
                  </p>
                )}
              </div>
            </div>
            {startConfirmSeconds > 0 && (
              <div className="mt-3 text-center text-sm font-semibold text-amber-800">
                Espera {startConfirmSeconds}s para confirmar
              </div>
            )}
            <div className="mt-6 flex gap-3">
              <button
                onClick={closeStartConfirm}
                className="flex-1 rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm font-semibold text-gray-600"
              >
                Cancelar
              </button>
              <button
                onClick={() =>
                  handleStart(
                    startConfirmContext.task,
                    startConfirmContext.workItem,
                    startConfirmContext.workerIds,
                    { skipConfirm: true }
                  )
                }
                className={clsx(
                  'flex-1 rounded-xl px-4 py-3 text-sm font-semibold text-white',
                  startConfirmSeconds > 0 || submitting
                    ? 'bg-gray-400 cursor-not-allowed'
                    : 'bg-amber-600 hover:bg-amber-700'
                )}
                disabled={startConfirmSeconds > 0 || submitting}
              >
                {startConfirmSeconds > 0
                  ? `Confirmar (${startConfirmSeconds}s)`
                  : 'Confirmar e iniciar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {activeModal === 'rework_details' && selectedRework && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-gray-900/40" onClick={closeModal} />
          <div className="relative w-full max-w-2xl rounded-2xl bg-white p-6 shadow-xl">
            <button onClick={closeModal} className="absolute right-4 top-4 text-gray-400">
              <X className="h-5 w-5" />
            </button>
            <h3 className="text-lg font-semibold text-gray-900">Detalle de retrabajo</h3>
            <p className="mt-1 text-sm text-gray-500">
              Modulo {selectedRework.module_number}
              {selectedRework.panel_code ? ` • ${selectedRework.panel_code}` : ''}
            </p>
            <div className="mt-4 space-y-3">
              <div className="rounded-xl border border-amber-100 bg-amber-50/40 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-[0.2em] text-amber-600">
                    Retrabajo
                  </span>
                  <span
                    className={clsx(
                      'px-2 py-0.5 rounded-full text-xs font-bold uppercase border',
                      reworkStatusClass(selectedRework.status)
                    )}
                  >
                    {formatReworkStatus(selectedRework.status)}
                  </span>
                  {selectedRework.task_status === 'Paused' && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border bg-amber-100 text-amber-700 border-amber-200">
                      Pausado
                    </span>
                  )}
                </div>
                <p className="mt-2 text-sm font-semibold text-gray-900">
                  {formatReworkDisplayTitle(selectedRework)}
                </p>
                <p className="mt-2 text-sm text-gray-700">{selectedRework.description}</p>
              </div>
              {selectedRework.failure_modes.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-gray-500">Fallas detectadas</p>
                  <p className="mt-1 text-sm text-gray-700">
                    {selectedRework.failure_modes.join(', ')}
                  </p>
                </div>
              )}
              {selectedRework.failure_notes && (
                <div>
                  <p className="text-xs font-semibold text-gray-500">Notas del inspector</p>
                  <p className="mt-1 text-sm text-gray-700">{selectedRework.failure_notes}</p>
                </div>
              )}
              <div>
                <p className="text-xs font-semibold text-gray-500">Registro</p>
                {selectedRework.evidence.length > 0 ? (
                  <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
                    {selectedRework.evidence.map((item) => (
                      <button
                        key={item.uri}
                        type="button"
                        onClick={() => openReworkEvidenceViewer(item)}
                        className="group relative overflow-hidden rounded-xl border border-gray-200 text-left"
                        title="Abrir evidencia"
                      >
                        {item.mime_type?.startsWith('video/') ? (
                          <video
                            src={`${API_BASE_URL}${item.uri}`}
                            className="h-28 w-full object-cover transition-transform duration-200 group-hover:scale-105"
                            muted
                            playsInline
                          />
                        ) : (
                          <img
                            src={`${API_BASE_URL}${item.uri}`}
                            alt="Registro Calidad"
                            className="h-28 w-full object-cover transition-transform duration-200 group-hover:scale-105"
                          />
                        )}
                        <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-gray-900/65 to-transparent px-2 py-1 text-[11px] font-semibold text-white">
                          {item.mime_type?.startsWith('video/') ? 'Video' : 'Click para ampliar'}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="mt-1 text-sm text-gray-500">No hay registros adjuntos.</p>
                )}
              </div>
            </div>
            <div className="mt-6 flex justify-end">
              <button
                onClick={closeModal}
                className="rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm font-semibold text-gray-600"
              >
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}

      {selectedReworkEvidence && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
          <button
            type="button"
            aria-label="Cerrar visor de evidencia"
            className="absolute inset-0 bg-gray-950/85"
            onClick={closeReworkImage}
          />
          <div className="relative z-10 w-full max-w-6xl rounded-2xl border border-white/15 bg-gray-900/95 p-3 shadow-2xl">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs font-semibold uppercase tracking-[0.18em] text-gray-300">
                Evidencia de calidad
              </div>
              <div className="flex items-center gap-2">
                {!selectedReworkEvidence.mime_type?.startsWith('video/') && (
                  <>
                    <button
                      type="button"
                      onClick={() => changeReworkImageZoom(-0.25)}
                      className="rounded-lg border border-white/20 px-3 py-2 text-sm font-semibold text-white hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                      disabled={reworkImageZoom <= 1}
                    >
                      -
                    </button>
                    <button
                      type="button"
                      onClick={() => setReworkImageZoom(1)}
                      className="rounded-lg border border-white/20 px-3 py-2 text-sm font-semibold text-white hover:bg-white/10"
                    >
                      {Math.round(reworkImageZoom * 100)}%
                    </button>
                    <button
                      type="button"
                      onClick={() => changeReworkImageZoom(0.25)}
                      className="rounded-lg border border-white/20 px-3 py-2 text-sm font-semibold text-white hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                      disabled={reworkImageZoom >= 4}
                    >
                      +
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={closeReworkImage}
                  className="inline-flex items-center gap-2 rounded-lg border border-white/20 px-3 py-2 text-sm font-semibold text-white hover:bg-white/10"
                >
                  <X className="h-4 w-4" /> Cerrar
                </button>
              </div>
            </div>
            <div className="max-h-[75vh] overflow-auto rounded-xl border border-white/10 bg-black/40 p-2">
              {selectedReworkEvidence.mime_type?.startsWith('video/') ? (
                <video
                  src={`${API_BASE_URL}${selectedReworkEvidence.uri}`}
                  controls
                  className="mx-auto block max-h-[72vh] w-full rounded-lg"
                />
              ) : (
                <img
                  src={`${API_BASE_URL}${selectedReworkEvidence.uri}`}
                  alt="Evidencia de calidad ampliada"
                  className="mx-auto block h-auto max-w-none rounded-lg"
                  style={{ width: `${reworkImageZoom * 100}%` }}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {activeModal === 'other_tasks' && selectedWorkItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-gray-900/40" onClick={closeModal} />
          <div className="relative w-full max-w-xl rounded-2xl bg-white p-6 shadow-xl">
            <button onClick={closeModal} className="absolute right-4 top-4 text-gray-400">
              <X className="h-5 w-5" />
            </button>
            <h3 className="text-lg font-semibold text-gray-900">Otras tareas</h3>
            <p className="mt-1 text-sm text-gray-500">
              Tareas no programadas disponibles para este modulo/panel.
            </p>
            <div className="mt-4 space-y-3 max-h-[60vh] overflow-y-auto">
              {sortTasksForDisplay(selectedWorkItem.other_tasks).map((task) => {
                const isCompleted = task.status === 'Completed';
                const workerParticipating = task.current_worker_participating ?? false;
                const dependencyBlocked = !isDependenciesSatisfied(task);
                const workerRestricted = !isWorkerAllowed(task, workerParticipating);
                const dependencyMessage = dependencyBlockedLabel(task);
                const workerMessage = workerRestrictionLabel(task);
                const startConcurrencyBlocked = !canStartTask(task);
                const resumeConcurrencyBlocked = !canStartTask(task, task.task_instance_id);
                const startBlocked =
                  dependencyBlocked || workerRestricted || startConcurrencyBlocked;
                const resumeBlocked =
                  dependencyBlocked || workerRestricted || resumeConcurrencyBlocked;
                const restrictionNote = [
                  dependencyMessage || null,
                  workerMessage || null,
                ]
                  .filter(Boolean)
                  .join(' - ');
                const startBlockTitle = buildBlockReason({
                  dependencyMessage,
                  workerMessage,
                  concurrencyBlocked: startConcurrencyBlocked,
                  concurrencyAction: 'starting',
                });
                const resumeBlockTitle = buildBlockReason({
                  dependencyMessage,
                  workerMessage,
                  concurrencyBlocked: resumeConcurrencyBlocked,
                  concurrencyAction: 'resuming',
                });
                const taskNameKey = buildTaskNameKey(task, selectedWorkItem.id);
                const isTaskNameExpanded = expandedTaskNames.has(taskNameKey);
                return (
                  <div
                    key={task.task_definition_id}
                    className={clsx(
                      'rounded-xl border border-gray-200 p-5',
                      isCompleted && 'bg-gray-50/70 opacity-70'
                    )}
                  >
                    <div className="flex min-w-0 items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => toggleTaskNameExpansion(taskNameKey)}
                        title={task.name}
                        aria-expanded={isTaskNameExpanded}
                        className={clsx(
                          'min-w-0 flex-1 break-words text-left text-sm font-semibold text-gray-900',
                          isTaskNameExpanded
                            ? 'whitespace-normal'
                            : 'overflow-hidden [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2]'
                        )}
                      >
                        {task.name}
                      </button>
                      <div className="shrink-0">{statusBadge(task.status)}</div>
                    </div>
                    {restrictionNote &&
                      (task.status === 'NotStarted' || task.status === 'Paused') && (
                        <div className="mt-1 text-xs font-semibold text-rose-600">
                          {restrictionNote}
                        </div>
                      )}
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      {task.status === 'NotStarted' && (
                        <button
                          onClick={() => handleStart(task, selectedWorkItem)}
                          disabled={startBlocked || submitting}
                          title={startBlocked ? startBlockTitle : undefined}
                          className={clsx(
                            'inline-flex items-center gap-2.5 rounded-lg px-6 py-4 text-base font-semibold text-white',
                            startBlocked
                              ? 'bg-gray-400 cursor-not-allowed'
                              : 'bg-gray-900 hover:bg-gray-800'
                          )}
                        >
                          <Play className="h-5 w-5" /> Iniciar
                        </button>
                      )}
                      {task.status === 'Paused' && (
                        <button
                          onClick={() => handleResume(task)}
                          disabled={resumeBlocked || submitting}
                          title={resumeBlocked ? resumeBlockTitle : undefined}
                          className={clsx(
                            'inline-flex items-center gap-2.5 rounded-lg px-6 py-4 text-base font-semibold text-white',
                            resumeBlocked
                              ? 'bg-gray-400 cursor-not-allowed'
                              : 'bg-blue-600 hover:bg-blue-700'
                          )}
                        >
                          <Play className="h-5 w-5" /> Reanudar
                        </button>
                      )}
                      {task.status === 'InProgress' && (
                        <span className="text-xs text-gray-500">Tarea ya en progreso</span>
                      )}
                    </div>
                  </div>
                );
              })}
              {selectedWorkItem.other_tasks.length === 0 && (
                <div className="text-sm text-gray-500">No hay otras tareas disponibles.</div>
              )}
            </div>
          </div>
        </div>
      )}

      {autoFocusNotice && activeTaskElsewhere && activeTaskProxy && showAutoFocusWarningModal && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-gray-900/80 backdrop-blur-sm" />
          <div className="relative w-full max-w-2xl overflow-hidden rounded-3xl bg-white shadow-2xl">
            <button
              onClick={handleBackFromActiveTaskWarning}
              disabled={submitting}
              aria-label="Volver"
              title="Volver"
              className="absolute left-4 top-4 z-10 inline-flex h-10 w-10 items-center justify-center rounded-full border border-amber-200 bg-white text-gray-700 shadow-sm transition-all hover:bg-amber-50 active:scale-95 disabled:opacity-50"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-5 border-b border-amber-100 bg-amber-50 pl-20 pr-8 py-6">
              <div className="rounded-2xl bg-amber-100 p-3.5 text-amber-700">
                <AlertTriangle className="h-8 w-8" />
              </div>
              <div>
                <h3 className="text-2xl font-bold text-gray-900">
                  {activeTaskOnAnotherLine
                    ? 'Tarea activa en otra línea'
                    : 'Tarea activa en otra estación'}
                </h3>
                <p className="mt-0.5 text-lg font-medium text-amber-800/80">
                  Resuelve tu tarea actual antes de continuar.
                </p>
              </div>
            </div>

            <div className="p-8">
              <div className="rounded-2xl border border-gray-200 bg-gray-50 p-6">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-bold uppercase tracking-wider text-gray-500">
                      Estás trabajando en:
                    </p>
                    <h4 className="mt-1 text-2xl font-bold text-gray-900 truncate">
                      {activeTaskProxy.name}
                    </h4>
                    {autoFocusNoticeDetails?.projectLabel && (
                      <p className="mt-1 text-sm font-medium text-gray-600 truncate">
                        {autoFocusNoticeDetails.projectLabel}
                      </p>
                    )}

                    {autoFocusNoticeDetails && (
                      <div className="mt-4 flex flex-wrap gap-2">
                        {autoFocusNoticeDetails.stationLabel && (
                          <span className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-sm font-bold text-gray-900 shadow-sm">
                            {autoFocusNoticeDetails.stationLabel}
                          </span>
                        )}
                        {autoFocusNoticeDetails.houseLabel && (
                          <span className="rounded-lg border border-indigo-100 bg-indigo-50 px-3 py-1.5 text-sm font-bold text-indigo-700 shadow-sm">
                            Casa {autoFocusNoticeDetails.houseLabel}
                          </span>
                        )}
                        {autoFocusNoticeDetails.moduleLabel && (
                          <span className="rounded-lg border border-blue-100 bg-blue-50 px-3 py-1.5 text-sm font-bold text-blue-700 shadow-sm">
                            {autoFocusNoticeDetails.moduleLabel}
                          </span>
                        )}
                        {autoFocusNoticeDetails.panelLabel && (
                          <span className="rounded-lg border border-emerald-100 bg-emerald-50 px-3 py-1.5 text-sm font-bold text-emerald-700 shadow-sm">
                            {autoFocusNoticeDetails.panelLabel}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="shrink-0">{statusBadge(activeTaskProxy.status)}</div>
                </div>

                {activeTaskProxy.notes && (
                  <div className="mt-4 rounded-xl border border-blue-100 bg-white p-4 text-gray-600 shadow-sm">
                    <div className="flex items-start gap-3">
                      <MessageSquare className="mt-0.5 h-5 w-5 shrink-0 text-blue-500" />
                      <p className="text-base italic leading-relaxed">"{activeTaskProxy.notes}"</p>
                    </div>
                  </div>
                )}
              </div>

              <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-end">
                <button
                  onClick={() => openActiveTaskCommandModal('comments')}
                  disabled={submitting}
                  className="flex items-center justify-center gap-2 rounded-xl border border-gray-200 bg-white px-6 py-4 text-lg font-bold text-gray-700 transition-all hover:bg-gray-50 active:scale-95 disabled:opacity-50"
                >
                  <MessageSquare className="h-5 w-5" /> Nota
                </button>

                {activeTaskProxy.status === 'InProgress' && (
                  <button
                    onClick={() => openActiveTaskCommandModal('pause')}
                    disabled={submitting}
                    className="flex items-center justify-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-6 py-4 text-lg font-bold text-amber-700 transition-all hover:bg-amber-100 active:scale-95 disabled:opacity-50"
                  >
                    <Pause className="h-5 w-5" /> Pausar
                  </button>
                )}

                {activeTaskProxy.status === 'Paused' && (
                  <button
                    onClick={() => handleResume(activeTaskProxy)}
                    disabled={submitting}
                    className="flex items-center justify-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-6 py-4 text-lg font-bold text-blue-700 transition-all hover:bg-blue-100 active:scale-95 disabled:opacity-50"
                  >
                    <Play className="h-5 w-5" /> Reanudar
                  </button>
                )}

                {(activeTaskProxy.status === 'InProgress' || activeTaskProxy.status === 'Paused') && (
                  <button
                    onClick={() => handleLeave({ ...activeTaskProxy, active_participant_count: undefined })}
                    disabled={submitting}
                    className="flex items-center justify-center gap-2 rounded-xl border border-gray-200 bg-white px-6 py-4 text-lg font-bold text-gray-700 transition-all hover:bg-gray-50 active:scale-95 disabled:opacity-50"
                  >
                    <LogOut className="h-5 w-5" /> Salir de la tarea
                  </button>
                )}

                {(activeTaskProxy.status === 'InProgress' || activeTaskProxy.status === 'Paused') && (
                  <button
                    onClick={() => handleCompleteFromActiveTaskWarning(activeTaskProxy)}
                    disabled={submitting}
                    className="flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-8 py-4 text-lg font-bold text-white shadow-lg shadow-blue-200 transition-all hover:bg-blue-700 hover:shadow-xl active:scale-95 disabled:opacity-50"
                  >
                    <CheckSquare className="h-6 w-6" />
                    {activeTaskProxy.advance_trigger ? 'Terminar y avanzar' : 'Terminar'}
                  </button>
                )}
              </div>

              {selectedStationContinueLabel && (
                <div className="mt-6 border-t border-gray-100 pt-6">
                  <p className="text-center text-sm text-gray-500">
                    Para continuar a{' '}
                    <span className="font-bold text-gray-900">{selectedStationContinueLabel}</span>{' '}
                    pausa o termina la tarea activa.
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default StationWorkspace;
