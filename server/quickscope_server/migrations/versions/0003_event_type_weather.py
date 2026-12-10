"""sessions get an event type and weather

Revision ID: 0003
Revises: 0002
"""
import sqlalchemy as sa
from alembic import op

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("sessions", sa.Column("event_type", sa.Text, nullable=False, server_default=""))
    op.add_column("sessions", sa.Column("weather", sa.Text, nullable=False, server_default=""))


def downgrade() -> None:
    op.drop_column("sessions", "weather")
    op.drop_column("sessions", "event_type")
