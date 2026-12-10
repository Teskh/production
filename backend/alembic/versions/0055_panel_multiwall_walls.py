"""Record which walls make up a multiwall panel definition.

Revision ID: 0055_panel_multiwall_walls
Revises: 0054_station_light_incidents
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "0055_panel_multiwall_walls"
down_revision = "0054_station_light_incidents"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "panel_definitions",
        sa.Column("multiwall_walls", postgresql.JSONB(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("panel_definitions", "multiwall_walls")
