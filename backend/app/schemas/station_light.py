from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class StationLightOutputs(BaseModel):
    red: int
    yellow: int
    green: int
    siren: int


class StationLightNotice(BaseModel):
    message: str
    level: str
    at: str


class StationLightStatus(BaseModel):
    enabled: bool
    disabled_reason: str | None = None
    transport: str | None = None
    description: str | None = None
    simulated: bool = False
    auto_connect: bool = False
    connected: bool = False
    ready: bool = False
    connected_since: str | None = None
    last_error: str | None = None
    color: str | None = None
    cycle: int | None = None
    siren_on: bool | None = None
    outputs: StationLightOutputs | None = None
    firmware: str | None = None
    last_report_at: str | None = None
    last_report_age_seconds: float | None = None
    pending_command: str | None = None
    notice: StationLightNotice | None = None
    station_label: str | None = None
    active_incident_id: int | None = None
    green_blocked_reason: str | None = None


class StationLightCommandResult(BaseModel):
    ok: bool
    outcome: str
    message: str
    command: str | None = None
    color: str | None = None
    cycle: int | None = None
    replies: list[str] = Field(default_factory=list)
    status: StationLightStatus | None = None


class StationLightSequenceStep(BaseModel):
    step: str
    result: StationLightCommandResult


class StationLightSequenceResult(BaseModel):
    ok: bool
    steps: list[StationLightSequenceStep]


class StationLightLogEntry(BaseModel):
    at: str
    direction: str  # tx | rx | info
    line: str


class StationLightIncidentRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    station_id: int | None
    station_label: str
    event_type: str
    light_color: str
    reason: str | None
    criticality: str | None
    observations: str | None
    reason_saved_at: datetime | None
    started_at: datetime
    ended_at: datetime | None
    duration_seconds: float | None
    status: str
    simulated: bool
    needs_reason: bool = False


class StationLightIncidentSummary(BaseModel):
    stops: int
    stop_minutes: float
    warnings: int
    active: int
    pending_reason: int


class StationLightIncidentList(BaseModel):
    incidents: list[StationLightIncidentRead]
    summary: StationLightIncidentSummary


class StationLightReasonUpdate(BaseModel):
    reason: str = Field(min_length=1, max_length=120)
    criticality: str | None = None
    observations: str | None = Field(default=None, max_length=4000)


class StationLightOptions(BaseModel):
    reasons: list[str]
    criticalities: list[str]


class StationLightSerialPort(BaseModel):
    device: str
    description: str
    likely_esp32: bool
