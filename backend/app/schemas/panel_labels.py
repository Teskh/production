from datetime import date, datetime
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class PanelLabelInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    work_unit_id: int = Field(gt=0)
    panel_definition_id: int = Field(gt=0)
    # One wall of a multiwall. Without it, a multiwall with recorded walls means all of them.
    wall: str | None = Field(default=None, min_length=1, max_length=40)
    description: str | None = Field(default=None, min_length=1, max_length=100)
    model: str | None = Field(default=None, min_length=1, max_length=80)
    area: Decimal | None = Field(default=None, gt=0, max_digits=10, decimal_places=2)
    correlativo: str | None = Field(default=None, min_length=1, max_length=40)
    label_date: date | None = None
    copies: int = Field(default=1, ge=1, le=10)


class PanelLabelData(BaseModel):
    description: str
    process: Literal["Paneles"] = "Paneles"
    model: str
    project: str
    module: int
    area: str
    label_date: date
    correlativo: str
    # Set on a wall label: the multiwall it belongs to and its position, e.g. "Multiwall 1 · 2/4".
    parent: str = ""


class PanelLabelPreview(BaseModel):
    target: PanelLabelInput
    data: PanelLabelData
    missing_fields: list[str]
    sources: dict[str, str]
    svg: str
    # Wall codes of the multiwall, in print order; empty for ordinary panels.
    walls: list[str] = []


class FinishedPanel(BaseModel):
    work_unit_id: int
    panel_definition_id: int
    panel_code: str
    project_name: str
    house_identifier: str | None
    module_number: int
    finished_at: datetime


class FinishedPanelsPage(BaseModel):
    items: list[FinishedPanel]
    has_more: bool
