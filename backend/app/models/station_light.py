from datetime import datetime

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class StationLightIncident(Base):
    """One red (stop) or yellow (warning) stretch confirmed by a station-light board."""

    __tablename__ = "station_light_incidents"

    id: Mapped[int] = mapped_column(primary_key=True)
    station_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("stations.id", ondelete="SET NULL"), nullable=True
    )
    station_label: Mapped[str] = mapped_column(String(200))
    event_type: Mapped[str] = mapped_column(String(20))  # stop | warning
    light_color: Mapped[str] = mapped_column(String(16))  # ROJO | AMARILLO
    reason: Mapped[str | None] = mapped_column(String(120), nullable=True)
    criticality: Mapped[str | None] = mapped_column(String(20), nullable=True)
    observations: Mapped[str | None] = mapped_column(Text, nullable=True)
    reason_saved_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    reason_saved_by_admin_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("admin_users.id", ondelete="SET NULL"), nullable=True
    )
    started_at: Mapped[datetime] = mapped_column(DateTime, index=True)
    ended_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    duration_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)
    status: Mapped[str] = mapped_column(String(16), index=True)  # active | resolved
    simulated: Mapped[bool] = mapped_column(Boolean, default=False)
