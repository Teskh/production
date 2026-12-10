"""Process-wide station-light service: builds the controller from settings and keeps the
incident log in step with confirmed colours.

The backend owns the port because browsers cannot open COM ports. Only one process may
hold a serial port, so run a single Uvicorn worker when this feature is enabled.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from contextlib import AbstractContextManager
from typing import Any

from sqlalchemy.orm import Session

from app.services.station_light import incidents
from app.services.station_light.controller import (
    CommandResult,
    ControllerTiming,
    StationLightController,
)
from app.services.station_light.protocol import LightColor
from app.services.station_light.transports import (
    FakeTransport,
    SerialTransport,
    TcpTransport,
    Transport,
)


logger = logging.getLogger(__name__)

TRANSPORTS = ("fake", "serial", "tcp")


class StationLightDisabledError(RuntimeError):
    pass


def build_transport(config: Any) -> Transport:
    kind = (getattr(config, "station_light_transport", "") or "").strip().lower()
    if kind == "fake":
        return FakeTransport()
    if kind == "serial":
        return SerialTransport(config.station_light_serial_port, config.station_light_baudrate)
    if kind == "tcp":
        return TcpTransport(
            config.station_light_tcp_host,
            config.station_light_tcp_token,
            config.station_light_tcp_port,
        )
    raise StationLightDisabledError(
        "La baliza está desactivada. Define STATION_LIGHT_TRANSPORT=fake|serial|tcp y reinicia el backend."
    )


class StationLightService:
    def __init__(
        self,
        controller: StationLightController,
        session_factory: Callable[[], AbstractContextManager[Session]],
        *,
        station_id: int | None = None,
        station_label: str = "Baliza ESP32",
    ) -> None:
        self.controller = controller
        self.session_factory = session_factory
        self.station_id = station_id
        self.station_label = station_label
        self._resolved_label: str | None = None
        self._incident_lock = threading.Lock()
        controller.add_confirmed_state_listener(self._on_confirmed_state)
        controller.add_green_request_listener(self._on_green_requested)

    # ---- lifecycle --------------------------------------------------------------

    def start(self) -> None:
        self.controller.start()

    def stop(self) -> None:
        self.controller.stop()

    # ---- listeners --------------------------------------------------------------

    def _label(self, db: Session) -> str:
        if self._resolved_label is None:
            label = self.station_label
            if self.station_id is not None:
                from app.models.stations import Station

                station = db.get(Station, self.station_id)
                if station is not None:
                    label = station.name
            self._resolved_label = label
        return self._resolved_label

    def _on_confirmed_state(self, color: LightColor, simulated: bool) -> None:
        with self._incident_lock, self.session_factory() as db:
            incidents.record_confirmed_state(
                db,
                color,
                station_id=self.station_id,
                station_label=self._label(db),
                simulated=simulated,
            )
            db.commit()
        if color is not LightColor.GREEN:
            self.controller.set_notice(
                f"{'Detención' if color is LightColor.RED else 'Advertencia'} registrada. "
                "Motivo obligatorio antes de volver a verde.",
                "warning",
            )
        else:
            self.controller.set_notice("Estación normal. La incidencia quedó cerrada en el historial.")

    def _on_green_requested(self) -> None:
        """Physical green button: authorize only if the reason is already saved."""

        with self.session_factory() as db:
            blocker = incidents.green_blocker(db, self.controller.color)
        if blocker:
            self.controller.set_notice(f"Verde solicitado desde la botonera. {blocker}", "error")
            return
        result = self.controller.authorize_green()
        level = "info" if result.ok else "error"
        self.controller.set_notice(f"Verde solicitado desde la botonera: {result.message}", level)

    # ---- dashboard commands -----------------------------------------------------

    def authorize_green(self, db: Session) -> CommandResult:
        self.controller.flush_listeners()  # the incident for the latest colour is written
        db.expire_all()
        blocker = incidents.green_blocker(db, self.controller.color)
        if blocker:
            return CommandResult(False, "reason_required", blocker)
        return self.controller.authorize_green()

    def authorize_green_for_diagnostics(self, db: Session, admin_id: int | None, admin_name: str) -> CommandResult:
        """Diagnostics may return to green without the operator form. The active incident
        is labeled as a diagnostic test (not silently skipped) so the log stays honest."""

        self.controller.flush_listeners()
        db.expire_all()
        with self._incident_lock:
            incident = incidents.active_incident(db)
            if incident is not None and incidents.needs_reason(incident):
                incidents.save_reason(
                    db,
                    incident.id,
                    reason=incidents.DIAGNOSTIC_REASON,
                    criticality="low",
                    observations=f"Verde autorizado desde Diagnóstico de baliza por {admin_name}.",
                    admin_id=admin_id,
                )
                db.commit()
        return self.controller.authorize_green()

    def set_yellow(self) -> CommandResult:
        if self.controller.color is LightColor.RED:
            return CommandResult(
                False, "blocked",
                "Amarillo bloqueado mientras la estación está en rojo. Guarda el motivo y vuelve a verde primero.",
            )
        return self.controller.set_yellow()

    def status(self, db: Session) -> dict[str, Any]:
        snapshot = self.controller.snapshot()
        active = incidents.active_incident(db)
        snapshot["station_label"] = self._label(db)
        snapshot["active_incident_id"] = active.id if active else None
        snapshot["green_blocked_reason"] = incidents.green_blocker(db, self.controller.color)
        return snapshot


_service: StationLightService | None = None
_service_lock = threading.Lock()


def init_service(config: Any, session_factory: Callable[[], AbstractContextManager[Session]]) -> StationLightService | None:
    """Create and start the singleton if ``STATION_LIGHT_TRANSPORT`` is set."""

    global _service
    with _service_lock:
        if _service is not None:
            return _service
        try:
            transport = build_transport(config)
        except StationLightDisabledError:
            return None
        controller = StationLightController(transport, timing=ControllerTiming())
        _service = StationLightService(
            controller,
            session_factory,
            station_id=config.station_light_station_id,
            station_label=config.station_light_station_label or "Baliza ESP32",
        )
        _service.start()
        logger.info("Station light started: %s", transport.description)
        return _service


def get_service() -> StationLightService:
    if _service is None:
        raise StationLightDisabledError(
            "La baliza está desactivada. Define STATION_LIGHT_TRANSPORT=fake|serial|tcp y reinicia el backend."
        )
    return _service


def shutdown_service() -> None:
    global _service
    with _service_lock:
        if _service is not None:
            _service.stop()
            _service = None


def set_service_for_tests(service: StationLightService | None) -> None:
    global _service
    _service = service
