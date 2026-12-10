"""Incident log driven only by colours the board confirmed.

* Confirmed ROJO opens a ``stop`` (criticality high); AMARILLO opens a ``warning``
  (medium). Repeating the same colour never creates a second record or resets the clock.
* Changing between red and yellow closes the previous stretch and opens a new one.
* Confirmed VERDE closes every active incident.
* Green may only be *authorized* once the active incident has a saved reason
  (``Otro`` additionally needs a description).
"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.station_light import StationLightIncident
from app.services.station_light.protocol import LightColor


REASONS = (
    "Falla mecánica",
    "Falla eléctrica",
    "Falta de material",
    "Problema de calidad",
    "Mantenimiento",
    "Error operacional",
    "Falta de personal",
    "Problema de suministro",
    "Otro",
)
DIAGNOSTIC_REASON = "Prueba de diagnóstico"
CRITICALITIES = ("low", "medium", "high", "critical")
EVENT_STOP = "stop"
EVENT_WARNING = "warning"
STATUS_ACTIVE = "active"
STATUS_RESOLVED = "resolved"


class IncidentValidationError(ValueError):
    pass


def utc_naive_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def needs_reason(incident: StationLightIncident) -> bool:
    if incident.reason_saved_at is None:
        return True
    reason = (incident.reason or "").strip()
    if not reason:
        return True
    return reason == "Otro" and not (incident.observations or "").strip()


def active_incidents(db: Session) -> list[StationLightIncident]:
    return list(
        db.execute(
            select(StationLightIncident)
            .where(StationLightIncident.status == STATUS_ACTIVE)
            .order_by(StationLightIncident.id.desc())
        ).scalars()
    )


def active_incident(db: Session) -> StationLightIncident | None:
    rows = active_incidents(db)
    return rows[0] if rows else None


def _close(incident: StationLightIncident, now: datetime) -> None:
    incident.status = STATUS_RESOLVED
    incident.ended_at = now
    incident.duration_seconds = max(0.0, (now - incident.started_at).total_seconds())


def record_confirmed_state(
    db: Session,
    color: LightColor,
    *,
    station_id: int | None,
    station_label: str,
    simulated: bool,
    now: datetime | None = None,
) -> StationLightIncident | None:
    """Apply one confirmed colour. Returns the incident that is active afterwards."""

    now = now or utc_naive_now()
    current = active_incidents(db)
    if color is LightColor.GREEN:
        for incident in current:
            _close(incident, now)
        db.flush()
        return None

    event_type = EVENT_STOP if color is LightColor.RED else EVENT_WARNING
    if current and current[0].event_type == event_type:
        return current[0]  # bounce / repeated colour: keep the original start time
    for incident in current:
        _close(incident, now)
    incident = StationLightIncident(
        station_id=station_id,
        station_label=station_label,
        event_type=event_type,
        light_color=color.value,
        criticality="high" if color is LightColor.RED else "medium",
        started_at=now,
        status=STATUS_ACTIVE,
        simulated=simulated,
    )
    db.add(incident)
    db.flush()
    return incident


def green_blocker(db: Session, device_color: LightColor | None) -> str | None:
    """Why green cannot be authorized right now, or ``None`` when it can."""

    incident = active_incident(db)
    if incident is not None and needs_reason(incident):
        return "Guarda el motivo de la incidencia activa antes de volver a verde."
    if incident is None and device_color in (LightColor.RED, LightColor.YELLOW):
        return "La incidencia aún no se ha registrado. Espera un momento y vuelve a intentarlo."
    return None


def save_reason(
    db: Session,
    incident_id: int,
    *,
    reason: str,
    criticality: str | None,
    observations: str | None,
    admin_id: int | None,
    now: datetime | None = None,
) -> StationLightIncident:
    incident = db.get(StationLightIncident, incident_id)
    if incident is None:
        raise LookupError("Incidencia no encontrada")
    reason = (reason or "").strip()
    notes = (observations or "").strip() or None
    if reason not in REASONS and reason != DIAGNOSTIC_REASON:
        raise IncidentValidationError("Selecciona un motivo de la lista.")
    if reason == "Otro" and not notes:
        raise IncidentValidationError("Describe el problema cuando el motivo sea «Otro».")
    if criticality is not None and criticality not in CRITICALITIES:
        raise IncidentValidationError("Criticidad inválida.")
    incident.reason = reason
    incident.observations = notes
    if criticality is not None:
        incident.criticality = criticality
    incident.reason_saved_at = now or utc_naive_now()
    incident.reason_saved_by_admin_id = admin_id
    db.flush()
    return incident


def list_incidents(db: Session, *, limit: int = 100, include_simulated: bool = True) -> list[StationLightIncident]:
    stmt = select(StationLightIncident)
    if not include_simulated:
        stmt = stmt.where(StationLightIncident.simulated.is_(False))
    return list(db.execute(stmt.order_by(StationLightIncident.id.desc()).limit(limit)).scalars())


def summary(db: Session, *, include_simulated: bool = True) -> dict[str, float | int]:
    base = select(StationLightIncident)
    if not include_simulated:
        base = base.where(StationLightIncident.simulated.is_(False))
    rows = list(db.execute(base).scalars())
    return {
        "stops": sum(1 for row in rows if row.event_type == EVENT_STOP),
        "stop_minutes": round(
            sum((row.duration_seconds or 0) for row in rows if row.event_type == EVENT_STOP) / 60, 1
        ),
        "warnings": sum(1 for row in rows if row.event_type == EVENT_WARNING),
        "active": sum(1 for row in rows if row.status == STATUS_ACTIVE),
        "pending_reason": sum(1 for row in rows if needs_reason(row)),
    }

