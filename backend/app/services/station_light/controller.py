"""Owns one station-light board: connection, heartbeat, confirmed state, and commands.

Rules carried over from the prototype dashboard:

* Only states the board *confirms* are reported. A command is sent and the controller
  waits (2.5 s by default) for the matching reply; a periodic ``ESTADO?`` answered just
  before the command can carry the previous colour, so only a matching reply confirms.
* ``ESTADO?`` heartbeat every 2 s; with no ``ESTADO:`` for 6 s the device is not ready.
* Green is reached with ``ESTADO?`` -> read ``CICLO:n`` -> ``AUTORIZAR:VERDE:n``.

Threads: a supervisor (connect, heartbeat, reconnect), a reader (parse incoming lines),
and a single dispatcher for callbacks so slow listeners never stall the reader.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import deque
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from app.services.station_light.protocol import (
    CMD_REQUEST_GREEN,
    CMD_SET_RED,
    CMD_SET_YELLOW,
    CMD_SILENCE_SIREN,
    CMD_STATUS,
    DeviceEvent,
    EventKind,
    LightColor,
    LineBuffer,
    OutputLevels,
    authorize_green_command,
    parse_line,
)
from app.services.station_light.transports import Transport, TransportError


logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ControllerTiming:
    heartbeat_interval: float = 2.0
    ready_timeout: float = 6.0
    confirm_timeout: float = 2.5
    reconnect_interval: float = 3.0
    read_timeout: float = 0.2
    supervisor_tick: float = 0.1


@dataclass(frozen=True)
class CommandResult:
    ok: bool
    outcome: str  # confirmed | requested | blocked | timeout | not_connected | not_ready | send_failed | busy
    message: str
    command: str | None = None
    color: LightColor | None = None
    cycle: int | None = None
    replies: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "outcome": self.outcome,
            "message": self.message,
            "command": self.command,
            "color": self.color.value if self.color else None,
            "cycle": self.cycle,
            "replies": list(self.replies),
        }


ConfirmedStateListener = Callable[[LightColor, bool], None]
GreenRequestListener = Callable[[], None]


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class StationLightController:
    def __init__(
        self,
        transport: Transport,
        *,
        timing: ControllerTiming | None = None,
        log_size: int = 300,
    ) -> None:
        self.transport = transport
        self.timing = timing or ControllerTiming()
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._command_lock = threading.Lock()
        self._stop = threading.Event()
        self._supervisor: threading.Thread | None = None
        self._reader: threading.Thread | None = None
        self._dispatcher = ThreadPoolExecutor(max_workers=1, thread_name_prefix="station-light-cb")
        self._state_listeners: list[ConfirmedStateListener] = []
        self._green_listeners: list[GreenRequestListener] = []

        self._seq = 0
        self._events: deque[tuple[int, DeviceEvent]] = deque(maxlen=200)
        self._log: deque[dict[str, Any]] = deque(maxlen=log_size)

        self.auto_connect = True
        self.connected = False
        self.connected_since: datetime | None = None
        self.last_error: str | None = None
        self.color: LightColor | None = None
        self.cycle: int | None = None
        self.siren_on: bool | None = None
        self.outputs: OutputLevels | None = None
        self.firmware: str | None = None
        self.last_report_at: datetime | None = None
        self._last_report_mono: float | None = None
        self._last_query_mono = 0.0
        self._next_connect_mono = 0.0
        self._connected_mono: float | None = None
        self._generation = 0
        self._confirmed_color: LightColor | None = None
        self._own_green_request = False
        self.pending_command: str | None = None
        self.notice: dict[str, Any] | None = None

    # ---- listeners --------------------------------------------------------------

    def add_confirmed_state_listener(self, listener: ConfirmedStateListener) -> None:
        self._state_listeners.append(listener)

    def add_green_request_listener(self, listener: GreenRequestListener) -> None:
        self._green_listeners.append(listener)

    def _dispatch(self, func: Callable[..., None], *args: Any) -> None:
        def run() -> None:
            try:
                func(*args)
            except Exception:  # pragma: no cover - listener bugs must not kill the link
                logger.exception("Station-light listener failed")

        try:
            self._dispatcher.submit(run)
        except RuntimeError:  # executor shut down
            pass

    def flush_listeners(self, timeout: float = 2.0) -> None:
        """Wait until every callback queued so far has run (never call from a listener)."""

        try:
            future = self._dispatcher.submit(lambda: None)
        except RuntimeError:
            return
        try:
            future.result(timeout)
        except Exception:
            pass

    # ---- lifecycle --------------------------------------------------------------

    def start(self) -> None:
        if self._supervisor and self._supervisor.is_alive():
            return
        self._stop.clear()
        self._supervisor = threading.Thread(
            target=self._supervise, name="station-light-supervisor", daemon=True
        )
        self._supervisor.start()

    def stop(self) -> None:
        self._stop.set()
        self._disconnect("Detenido")
        if self._supervisor and self._supervisor is not threading.current_thread():
            self._supervisor.join(timeout=2)
        self._supervisor = None
        # Bounded: once disconnected, a listener waiting on a confirmation returns at once.
        self._dispatcher.shutdown(wait=True, cancel_futures=True)

    def connect_now(self) -> None:
        with self._lock:
            self.auto_connect = True
            self._next_connect_mono = 0.0
        self.start()

    def disconnect(self) -> None:
        with self._lock:
            self.auto_connect = False
        self._disconnect("Desconectado manualmente")

    @property
    def ready(self) -> bool:
        with self._lock:
            if not self.connected or self._last_report_mono is None:
                return False
            return time.monotonic() - self._last_report_mono <= self.timing.ready_timeout

    # ---- supervisor / reader ----------------------------------------------------

    def _supervise(self) -> None:
        while not self._stop.is_set():
            now = time.monotonic()
            if not self.connected:
                if self.auto_connect and now >= self._next_connect_mono:
                    self._try_connect()
            else:
                if now - self._last_query_mono >= self.timing.heartbeat_interval:
                    self._last_query_mono = now
                    self._send_quietly(CMD_STATUS)
                reference = self._last_report_mono or (self._connected_mono or now)
                if now - reference > self.timing.ready_timeout and self.transport.reconnect_on_silence:
                    self._disconnect("Sin respuesta del ESP32; reintentando")
            self._stop.wait(self.timing.supervisor_tick)

    def _try_connect(self) -> None:
        try:
            self.transport.open()
        except TransportError as exc:
            with self._lock:
                self.last_error = str(exc)
                self._next_connect_mono = time.monotonic() + self.timing.reconnect_interval
            self._log_entry("info", f"Conexión fallida: {exc}")
            return
        with self._lock:
            self.connected = True
            self.connected_since = _utc_now()
            self._connected_mono = time.monotonic()
            self.last_error = None
            self._reset_device_state()
            self._generation += 1
            generation = self._generation
        self._log_entry("info", f"Conectado: {self.transport.description}")
        self._reader = threading.Thread(
            target=self._read_loop, args=(generation,), name="station-light-reader", daemon=True
        )
        self._reader.start()
        self._last_query_mono = time.monotonic()
        self._send_quietly(CMD_STATUS)

    def _reset_device_state(self) -> None:
        self.color = None
        self.cycle = None
        self.siren_on = None
        self.outputs = None
        self._last_report_mono = None
        self._confirmed_color = None

    def _disconnect(self, reason: str) -> None:
        with self._cond:
            was_connected = self.connected
            self.connected = False
            self._reset_device_state()
            self._next_connect_mono = time.monotonic() + self.timing.reconnect_interval
            if was_connected:
                self.last_error = reason
            self._cond.notify_all()
        try:
            self.transport.close()
        except Exception:  # pragma: no cover
            pass
        if was_connected:
            self._log_entry("info", reason)

    def _read_loop(self, generation: int) -> None:
        buffer = LineBuffer()
        transport = self.transport

        def current() -> bool:
            return self.connected and self._generation == generation

        while not self._stop.is_set() and current():
            try:
                chunk = transport.read(self.timing.read_timeout)
            except TransportError as exc:
                if current():
                    self._disconnect(f"Enlace perdido: {exc}")
                return
            if not chunk:
                continue
            for line in buffer.feed(chunk):
                if not current():
                    return
                self._handle_line(line)

    def _handle_line(self, line: str) -> None:
        event = parse_line(line)
        if event is None:
            return
        self._log_entry("rx", line)
        state_changed: LightColor | None = None
        green_requested = False
        with self._cond:
            self._seq += 1
            self._events.append((self._seq, event))
            kind = event.kind
            if kind is EventKind.STATE and event.color is not None:
                self.color = event.color
                self.last_report_at = _utc_now()
                self._last_report_mono = time.monotonic()
                if event.color is not self._confirmed_color:
                    self._confirmed_color = event.color
                    state_changed = event.color
            elif kind is EventKind.CYCLE:
                self.cycle = event.cycle
            elif kind is EventKind.SIREN:
                self.siren_on = event.siren_on
            elif kind is EventKind.OUTPUTS:
                self.outputs = event.outputs
            elif kind is EventKind.FIRMWARE:
                self.firmware = event.text
            elif kind is EventKind.READY:
                # The board rebooted: its cycle and outputs are new; ask again.
                self._reset_device_state()
                self.set_notice("El ESP32 se reinició (LISTO). Estado inicial: verde.", "warning")
            elif kind is EventKind.GREEN_REQUESTED:
                green_requested = not self._own_green_request
            self._cond.notify_all()
        if event.kind is EventKind.READY:
            self._send_quietly(CMD_STATUS)
        if state_changed is not None:
            for listener in self._state_listeners:
                self._dispatch(listener, state_changed, self.transport.simulated)
        if green_requested:
            for listener in self._green_listeners:
                self._dispatch(listener)

    # ---- sending ----------------------------------------------------------------

    def _log_entry(self, direction: str, line: str) -> None:
        with self._lock:
            self._log.append({"at": _utc_now().isoformat(), "direction": direction, "line": line})

    def _send_quietly(self, command: str) -> bool:
        try:
            self.transport.write_line(command)
        except TransportError as exc:
            self._disconnect(f"Error de envío: {exc}")
            return False
        self._log_entry("tx", command)
        return True

    def _current_seq(self) -> int:
        with self._lock:
            return self._seq

    def _await(
        self, after_seq: int, predicate: Callable[[DeviceEvent], bool], timeout: float
    ) -> tuple[DeviceEvent | None, list[str]]:
        deadline = time.monotonic() + timeout
        with self._cond:
            while True:
                seen = [(seq, event) for seq, event in self._events if seq > after_seq]
                for _seq, event in seen:
                    if predicate(event):
                        return event, [item.raw for _, item in seen]
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not self.connected:
                    return None, [item.raw for _, item in seen]
                self._cond.wait(remaining)

    def set_notice(self, message: str, level: str = "info") -> None:
        with self._lock:
            self.notice = {"message": message, "level": level, "at": _utc_now().isoformat()}

    def _precheck(self, command: str, require_ready: bool = True) -> CommandResult | None:
        if not self.connected:
            return CommandResult(False, "not_connected", "El ESP32 no está conectado.", command)
        if require_ready and not self.ready:
            return CommandResult(
                False,
                "not_ready",
                "El ESP32 está conectado pero no ha confirmado su estado. Espera o lee el estado.",
                command,
            )
        return None

    def _exchange(
        self,
        command: str,
        predicate: Callable[[DeviceEvent], bool],
        *,
        require_ready: bool = True,
    ) -> tuple[CommandResult | None, DeviceEvent | None, list[str]]:
        failure = self._precheck(command, require_ready)
        if failure:
            return failure, None, []
        start = self._current_seq()
        with self._lock:
            self.pending_command = command
        try:
            if not self._send_quietly(command):
                return CommandResult(False, "send_failed", "No se pudo enviar la orden al ESP32.", command), None, []
            event, replies = self._await(start, predicate, self.timing.confirm_timeout)
        finally:
            with self._lock:
                self.pending_command = None
        if event is None:
            message = (
                "Se perdió la conexión esperando la confirmación."
                if not self.connected
                else "El ESP32 no confirmó la orden. Revisa el estado físico y la conexión."
            )
            return CommandResult(False, "timeout", message, command, replies=replies), None, replies
        return None, event, replies

    def _run(self, func: Callable[[], CommandResult]) -> CommandResult:
        if not self._command_lock.acquire(timeout=self.timing.confirm_timeout * 3):
            return CommandResult(False, "busy", "Otra orden sigue esperando confirmación.")
        try:
            return func()
        finally:
            self._command_lock.release()

    # ---- commands ---------------------------------------------------------------

    def query_status(self) -> CommandResult:
        def run() -> CommandResult:
            failure, event, replies = self._exchange(
                CMD_STATUS, lambda e: e.kind is EventKind.STATE, require_ready=False
            )
            if failure:
                return failure
            assert event is not None
            return CommandResult(
                True, "confirmed", f"Estado leído: {event.color.value}.", CMD_STATUS,
                color=event.color, cycle=self.cycle, replies=replies,
            )

        return self._run(run)

    def set_red(self) -> CommandResult:
        def run() -> CommandResult:
            failure, event, replies = self._exchange(
                CMD_SET_RED, lambda e: e.kind is EventKind.STATE and e.color is LightColor.RED
            )
            if failure:
                return failure
            return CommandResult(
                True, "confirmed", "ESP32 confirmó ROJO (sirena activada).", CMD_SET_RED,
                color=LightColor.RED, cycle=self.cycle, replies=replies,
            )

        return self._run(run)

    def set_yellow(self) -> CommandResult:
        def run() -> CommandResult:
            failure, event, replies = self._exchange(
                CMD_SET_YELLOW,
                lambda e: (e.kind is EventKind.STATE and e.color is LightColor.YELLOW)
                or e.kind is EventKind.BLOCKED_YELLOW,
            )
            if failure:
                return failure
            assert event is not None
            if event.kind is EventKind.BLOCKED_YELLOW:
                return CommandResult(
                    False, "blocked",
                    "El ESP32 bloqueó AMARILLO porque está en ROJO (la sirena se silenció). "
                    "Pasa primero a verde.",
                    CMD_SET_YELLOW, color=self.color, cycle=self.cycle, replies=replies,
                )
            return CommandResult(
                True, "confirmed", "ESP32 confirmó AMARILLO.", CMD_SET_YELLOW,
                color=LightColor.YELLOW, cycle=self.cycle, replies=replies,
            )

        return self._run(run)

    def request_green(self) -> CommandResult:
        """Send ``SET:VERDE``: the firmware only acknowledges a request; nothing changes."""

        def run() -> CommandResult:
            with self._lock:
                self._own_green_request = True
            try:
                failure, _event, replies = self._exchange(
                    CMD_REQUEST_GREEN, lambda e: e.kind is EventKind.GREEN_REQUESTED
                )
            finally:
                with self._lock:
                    self._own_green_request = False
            if failure:
                return failure
            return CommandResult(
                True, "requested",
                f"ESP32 respondió SOLICITUD:VERDE; la luz sigue en {self.color.value if self.color else '?'}. "
                "Para pasar a verde hace falta AUTORIZAR:VERDE:<ciclo>.",
                CMD_REQUEST_GREEN, color=self.color, cycle=self.cycle, replies=replies,
            )

        return self._run(run)

    def authorize_green(self) -> CommandResult:
        """``ESTADO?`` -> fresh ``CICLO:n`` -> ``AUTORIZAR:VERDE:n`` -> wait ``ESTADO:VERDE``."""

        def run() -> CommandResult:
            start = self._current_seq()
            failure, state_event, replies = self._exchange(
                CMD_STATUS, lambda e: e.kind is EventKind.STATE
            )
            if failure:
                return failure
            with self._lock:
                fresh_cycles = [
                    event.cycle for seq, event in self._events
                    if seq > start and event.kind is EventKind.CYCLE and event.cycle is not None
                ]
            if not fresh_cycles:
                return CommandResult(
                    False, "blocked",
                    "El ESP32 no informó CICLO. Actualiza el firmware antes de autorizar verde.",
                    CMD_STATUS, color=self.color, replies=replies,
                )
            cycle = fresh_cycles[-1]
            command = authorize_green_command(cycle)
            failure, event, more = self._exchange(
                command,
                lambda e: (e.kind is EventKind.STATE and e.color is LightColor.GREEN)
                or e.kind is EventKind.BLOCKED_CYCLE,
            )
            replies = replies + more
            if failure:
                return CommandResult(
                    failure.ok, failure.outcome, failure.message, command, cycle=cycle, replies=replies
                )
            assert event is not None
            if event.kind is EventKind.BLOCKED_CYCLE:
                return CommandResult(
                    False, "blocked",
                    "El ESP32 rechazó la autorización (BLOQUEADO:CICLO): el estado cambió entretanto. "
                    "Vuelve a intentarlo.",
                    command, color=self.color, cycle=cycle, replies=replies,
                )
            return CommandResult(
                True, "confirmed", f"ESP32 confirmó VERDE (ciclo {cycle} autorizado).",
                command, color=LightColor.GREEN, cycle=self.cycle, replies=replies,
            )

        return self._run(run)

    def silence_siren(self) -> CommandResult:
        def run() -> CommandResult:
            failure, _event, replies = self._exchange(
                CMD_SILENCE_SIREN, lambda e: e.kind is EventKind.SIREN and e.siren_on is False
            )
            if failure:
                return failure
            return CommandResult(
                True, "confirmed",
                "ESP32 confirmó la sirena apagada. La luz y la incidencia mantienen su estado.",
                CMD_SILENCE_SIREN, color=self.color, cycle=self.cycle, replies=replies,
            )

        return self._run(run)

    # ---- snapshot ---------------------------------------------------------------

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            age = (
                round(time.monotonic() - self._last_report_mono, 1)
                if self._last_report_mono is not None
                else None
            )
            return {
                "transport": self.transport.kind,
                "description": self.transport.description,
                "simulated": self.transport.simulated,
                "auto_connect": self.auto_connect,
                "connected": self.connected,
                "ready": self.ready,
                "connected_since": self.connected_since.isoformat() if self.connected_since else None,
                "last_error": self.last_error,
                "color": self.color.value if self.color else None,
                "cycle": self.cycle,
                "siren_on": self.siren_on,
                "outputs": self.outputs.as_dict() if self.outputs else None,
                "firmware": self.firmware,
                "last_report_at": self.last_report_at.isoformat() if self.last_report_at else None,
                "last_report_age_seconds": age,
                "pending_command": self.pending_command,
                "notice": dict(self.notice) if self.notice else None,
            }

    def recent_log(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            items = list(self._log)
        return items[-limit:]
