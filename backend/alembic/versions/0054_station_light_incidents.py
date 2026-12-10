"""Record red/yellow incidents confirmed by the ESP32 station light.

Revision ID: 0054_station_light_incidents
Revises: 0053_qc_rework_cancellation
"""

from alembic import op
import sqlalchemy as sa


revision = "0054_station_light_incidents"
down_revision = "0053_qc_rework_cancellation"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "station_light_incidents",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "station_id",
            sa.Integer(),
            sa.ForeignKey("stations.id", ondelete="SET NULL", name="fk_station_light_incidents_station_id"),
            nullable=True,
        ),
        sa.Column("station_label", sa.String(length=200), nullable=False),
        sa.Column("event_type", sa.String(length=20), nullable=False),
        sa.Column("light_color", sa.String(length=16), nullable=False),
        sa.Column("reason", sa.String(length=120), nullable=True),
        sa.Column("criticality", sa.String(length=20), nullable=True),
        sa.Column("observations", sa.Text(), nullable=True),
        sa.Column("reason_saved_at", sa.DateTime(), nullable=True),
        sa.Column(
            "reason_saved_by_admin_id",
            sa.Integer(),
            sa.ForeignKey(
                "admin_users.id",
                ondelete="SET NULL",
                name="fk_station_light_incidents_reason_saved_by_admin_id",
            ),
            nullable=True,
        ),
        sa.Column("started_at", sa.DateTime(), nullable=False),
        sa.Column("ended_at", sa.DateTime(), nullable=True),
        sa.Column("duration_seconds", sa.Float(), nullable=True),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("simulated", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.create_index("ix_station_light_incidents_started_at", "station_light_incidents", ["started_at"])
    op.create_index("ix_station_light_incidents_status", "station_light_incidents", ["status"])


def downgrade() -> None:
    op.drop_index("ix_station_light_incidents_status", table_name="station_light_incidents")
    op.drop_index("ix_station_light_incidents_started_at", table_name="station_light_incidents")
    op.drop_table("station_light_incidents")
