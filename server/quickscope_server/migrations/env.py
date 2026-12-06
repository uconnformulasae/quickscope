"""Alembic environment. Always driven programmatically via ``db.run_migrations``."""

from alembic import context

from quickscope_server.models import metadata

connection = context.config.attributes["connection"]
context.configure(connection=connection, target_metadata=metadata)
with context.begin_transaction():
    context.run_migrations()
