"""ESP32 station light: live status, dashboard commands, incidents, and diagnostics.

Command endpoints are synchronous: each one blocks (in FastAPI's threadpool) until the
board confirms the change or the 2.5 s confirmation window expires.
"""

from __future__ import annotations

import time

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from app.api.deps import get_db, require_sysadmin
from app.models.admin import AdminUser
from app.schemas.station_light import (
    StationLightCommandResult,
    StationLightIncidentList,
    StationLightIncidentRead,
    StationLightLogEntry,
    StationLightOptions,
    StationLightReasonUpdate,
    StationLightSequenceResult,
    StationLightSequenceStep,
    StationLightSerialPort,
    StationLightStatus,
)
from app.services.station_light import incidents
from app.services.station_light import service as station_light_service
from app.services.station_light.controller import CommandResult
from app.services.station_light.protocol import LightColor
from app.services.station_light.transports import FakeTransport, list_serial_ports


router = APIRouter()


def _service() -> station_light_service.StationLightService:
    try:
        return station_light_service.get_service()
    except station_light_service.StationLightDisabledError as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc


def _status(db: Session) -> StationLightStatus:
    try:
        svc = station_light_service.get_service()
    except station_light_service.StationLightDisabledError as exc:
        return StationLightStatus(enabled=False, disabled_reason=str(exc))
    return StationLightStatus(enabled=True, **svc.status(db))


def _result(result: CommandResult, db: Session) -> StationLightCommandResult:
    db.expire_all()
    return StationLightCommandResult(**result.as_dict(), status=_status(db))


def _incident_read(incident) -> StationLightIncidentRead:
    item = StationLightIncidentRead.model_validate(incident)
    item.needs_reason = incidents.needs_reason(incident)
    return item


def _admin_name(admin: AdminUser) -> str:
    return f"{admin.first_name} {admin.last_name}".strip() or f"admin #{admin.id}"


# ---- status -----------------------------------------------------------------------


@router.get("/status", response_model=StationLightStatus)
def get_status(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    return _status(db)


@router.get("/options", response_model=StationLightOptions)
def get_options(_admin: AdminUser = Depends(require_sysadmin)):
    return StationLightOptions(reasons=list(incidents.REASONS), criticalities=list(incidents.CRITICALITIES))


@router.post("/connect", response_model=StationLightStatus)
def connect(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    _service().controller.connect_now()
    return _status(db)


@router.post("/disconnect", response_model=StationLightStatus)
def disconnect(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    _service().controller.disconnect()
    return _status(db)


# ---- dashboard commands (respect incident rules) ----------------------------------


@router.post("/commands/red", response_model=StationLightCommandResult)
def command_red(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    return _result(_service().controller.set_red(), db)


@router.post("/commands/yellow", response_model=StationLightCommandResult)
def command_yellow(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    return _result(_service().set_yellow(), db)


@router.post("/commands/green", response_model=StationLightCommandResult)
def command_green(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    return _result(_service().authorize_green(db), db)


@router.post("/commands/silence-siren", response_model=StationLightCommandResult)
def command_silence(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    return _result(_service().controller.silence_siren(), db)


# ---- incidents --------------------------------------------------------------------


@router.get("/incidents", response_model=StationLightIncidentList)
def get_incidents(
    limit: int = Query(100, ge=1, le=500),
    include_simulated: bool = Query(True),
    db: Session = Depends(get_db),
    _admin: AdminUser = Depends(require_sysadmin),
):
    rows = incidents.list_incidents(db, limit=limit, include_simulated=include_simulated)
    return StationLightIncidentList(
        incidents=[_incident_read(row) for row in rows],
        summary=incidents.summary(db, include_simulated=include_simulated),
    )


@router.put("/incidents/{incident_id}/reason", response_model=StationLightIncidentRead)
def put_incident_reason(
    incident_id: int,
    payload: StationLightReasonUpdate,
    db: Session = Depends(get_db),
    admin: AdminUser = Depends(require_sysadmin),
):
    try:
        incident = incidents.save_reason(
            db,
            incident_id,
            reason=payload.reason,
            criticality=payload.criticality,
            observations=payload.observations,
            admin_id=admin.id,
        )
    except LookupError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    except incidents.IncidentValidationError as exc:
        raise HTTPException(422, str(exc)) from exc
    db.commit()
    db.refresh(incident)
    return _incident_read(incident)


# ---- diagnostics (test buttons) ---------------------------------------------------


@router.get("/diagnostics/log", response_model=list[StationLightLogEntry])
def get_log(limit: int = Query(100, ge=1, le=300), _admin: AdminUser = Depends(require_sysadmin)):
    return _service().controller.recent_log(limit)


@router.get("/diagnostics/serial-ports", response_model=list[StationLightSerialPort])
def get_serial_ports(_admin: AdminUser = Depends(require_sysadmin)):
    return list_serial_ports()


@router.post("/diagnostics/query-status", response_model=StationLightCommandResult)
def diagnostics_query(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    return _result(_service().controller.query_status(), db)


@router.post("/diagnostics/red", response_model=StationLightCommandResult)
def diagnostics_red(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    return _result(_service().controller.set_red(), db)


@router.post("/diagnostics/yellow", response_model=StationLightCommandResult)
def diagnostics_yellow(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    # Sent even while red so the firmware's BLOQUEADO:AMARILLO can be observed.
    return _result(_service().controller.set_yellow(), db)


@router.post("/diagnostics/request-green", response_model=StationLightCommandResult)
def diagnostics_request_green(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    return _result(_service().controller.request_green(), db)


@router.post("/diagnostics/authorize-green", response_model=StationLightCommandResult)
def diagnostics_authorize_green(db: Session = Depends(get_db), admin: AdminUser = Depends(require_sysadmin)):
    result = _service().authorize_green_for_diagnostics(db, admin.id, _admin_name(admin))
    return _result(result, db)


@router.post("/diagnostics/silence-siren", response_model=StationLightCommandResult)
def diagnostics_silence(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    return _result(_service().controller.silence_siren(), db)


@router.post("/diagnostics/sequence", response_model=StationLightSequenceResult)
def diagnostics_sequence(
    dwell_seconds: float = Query(2.0, ge=0, le=10),
    db: Session = Depends(get_db),
    admin: AdminUser = Depends(require_sysadmin),
):
    """Red -> green (authorized) -> yellow -> green, stopping at the first failure."""

    svc = _service()
    name = _admin_name(admin)
    steps = [
        ("ROJO", svc.controller.set_red),
        ("VERDE (autorizado)", lambda: svc.authorize_green_for_diagnostics(db, admin.id, name)),
        ("AMARILLO", svc.controller.set_yellow),
        ("VERDE (autorizado)", lambda: svc.authorize_green_for_diagnostics(db, admin.id, name)),
    ]
    done: list[StationLightSequenceStep] = []
    for index, (label, action) in enumerate(steps):
        if index and dwell_seconds:
            time.sleep(dwell_seconds)  # let a person see each lamp
        result = action()
        done.append(StationLightSequenceStep(step=label, result=_result(result, db)))
        if not result.ok:
            return StationLightSequenceResult(ok=False, steps=done)
    return StationLightSequenceResult(ok=True, steps=done)


def _fake_transport() -> FakeTransport:
    transport = _service().controller.transport
    if not isinstance(transport, FakeTransport):
        raise HTTPException(
            status.HTTP_409_CONFLICT, "Solo disponible con el simulador (STATION_LIGHT_TRANSPORT=fake)."
        )
    return transport


@router.post("/diagnostics/simulator/button/{color}", response_model=StationLightStatus)
def simulator_button(color: LightColor, db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    _fake_transport().press_button(color)
    time.sleep(0.15)
    _service().controller.flush_listeners()
    return _status(db)


@router.post("/diagnostics/simulator/reboot", response_model=StationLightStatus)
def simulator_reboot(db: Session = Depends(get_db), _admin: AdminUser = Depends(require_sysadmin)):
    _fake_transport().reboot_device()
    time.sleep(0.15)
    _service().controller.flush_listeners()
    return _status(db)
