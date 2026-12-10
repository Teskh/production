"""Optional area per wall of a multiwall panel definition.

Revision ID: 0056_panel_multiwall_wall_areas
Revises: 0055_panel_multiwall_walls
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "0056_panel_multiwall_wall_areas"
down_revision = "0055_panel_multiwall_walls"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "panel_definitions",
        sa.Column("multiwall_wall_areas", postgresql.JSONB(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("panel_definitions", "multiwall_wall_areas")
