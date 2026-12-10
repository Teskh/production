from datetime import datetime

from pydantic import BaseModel, ConfigDict, field_validator, model_validator

MAX_MULTIWALL_WALLS = 20
MAX_WALL_CODE_LENGTH = 40


def normalize_multiwall_walls(value: list[str] | None) -> list[str] | None:
    """Trim and upper-case wall codes; an empty list means no walls recorded."""
    if value is None:
        return None
    walls = [" ".join(str(code).split()).upper() for code in value]
    walls = [code for code in walls if code]
    if len(walls) > MAX_MULTIWALL_WALLS:
        raise ValueError(f"Un multiwall admite como máximo {MAX_MULTIWALL_WALLS} paredes.")
    if any(len(code) > MAX_WALL_CODE_LENGTH for code in walls):
        raise ValueError(f"Cada código de pared admite como máximo {MAX_WALL_CODE_LENGTH} caracteres.")
    if len(set(walls)) != len(walls):
        raise ValueError("Hay paredes repetidas en el multiwall.")
    return walls or None


def normalize_multiwall_wall_areas(value: dict[str, float | None] | None) -> dict[str, float] | None:
    """Key areas by cleaned wall code; walls without an area are left out."""
    if value is None:
        return None
    areas: dict[str, float] = {}
    for code, area in value.items():
        code = " ".join(str(code).split()).upper()
        if not code or area is None:
            continue
        if not 0 < area < 10_000:
            raise ValueError("El área de cada pared debe ser un número positivo.")
        areas[code] = round(float(area), 2)
    return areas or None


class MultiwallWallsMixin(BaseModel):
    multiwall_walls: list[str] | None = None
    multiwall_wall_areas: dict[str, float | None] | None = None

    @field_validator("multiwall_walls")
    @classmethod
    def _normalize_walls(cls, value: list[str] | None) -> list[str] | None:
        return normalize_multiwall_walls(value)

    @field_validator("multiwall_wall_areas")
    @classmethod
    def _normalize_wall_areas(cls, value: dict[str, float | None] | None) -> dict[str, float] | None:
        return normalize_multiwall_wall_areas(value)

    @model_validator(mode="after")
    def _areas_follow_walls(self):
        # When both are sent, areas for walls no longer in the list are dropped.
        if "multiwall_walls" in self.model_fields_set and self.multiwall_wall_areas:
            walls = set(self.multiwall_walls or [])
            kept = {code: area for code, area in self.multiwall_wall_areas.items() if code in walls}
            self.multiwall_wall_areas = kept or None
        return self


class PanelDefinitionBase(MultiwallWallsMixin):
    house_type_id: int
    module_sequence_number: int
    sub_type_id: int | None = None
    group: str
    panel_code: str
    panel_area: float | None = None
    panel_length_m: float | None = None
    panel_sequence_number: int | None = None
    applicable_task_ids: list[int] | None = None
    task_durations_json: list[float | None] | None = None


class PanelDefinitionCreate(PanelDefinitionBase):
    pass


class PanelDefinitionUpdate(MultiwallWallsMixin):
    house_type_id: int | None = None
    module_sequence_number: int | None = None
    sub_type_id: int | None = None
    group: str | None = None
    panel_code: str | None = None
    panel_area: float | None = None
    panel_length_m: float | None = None
    panel_sequence_number: int | None = None
    applicable_task_ids: list[int] | None = None
    task_durations_json: list[float | None] | None = None


class PanelDefinitionRead(PanelDefinitionBase):
    id: int
    archived_at: datetime | None = None
    archived_by_user_id: int | None = None

    model_config = ConfigDict(from_attributes=True)


class PanelDefinitionUsageRead(BaseModel):
    task_instances: int
    qc_checks: int
