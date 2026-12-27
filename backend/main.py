"""QuickScope backend: the FastAPI app, its middleware and routers.

Run by entry.py (desktop builds) or ``uvicorn main:app``.
"""

import logging
import sys
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from auth import TOKEN_HEADER, TokenMiddleware, health_proof
from origins import ALLOWED_ORIGINS, LocalOnlyMiddleware
from parsers import isolated, parse_cache
from routes import sessions, analysis, settings, live, live_layouts
from services import session_store
from services.aim_live_logging import setup_aim_live_file_logging

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(name)s] %(levelname)s: %(message)s",
)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    log_path = setup_aim_live_file_logging()
    logger.info("AiM live diagnostics log file: %s", log_path)
    result = session_store.migrate_legacy_entries()
    if result["pruned"] or result["cleaned"]:
        logger.info(
            "Migrated session index from cloud-sync era: %d remote-only entries removed, %d cleaned",
            result["pruned"],
            result["cleaned"],
        )
    stale_uploads = session_store.sweep_upload_temp_files()
    if stale_uploads:
        logger.info("Removed %d unfinished upload file(s)", stale_uploads)
    parse_cache.sweep()
    if getattr(sys, "frozen", False):
        # Only packaged builds: a dev server or a test may never parse, so it
        # should not pay for an idle child. A thread, because spawning
        # re-executes the bundled binary.
        threading.Thread(target=isolated.prewarm, name="quickscope-parse-prewarm", daemon=True).start()
    yield
    isolated.shutdown()


app = FastAPI(title="QuickScope Backend", lifespan=lifespan)

# Innermost: CORS answers a preflight before the token is checked, and a 401
# still goes out with the headers that let the browser read it (see auth.py).
app.add_middleware(TokenMiddleware)

# Only the local UI may call the API from a browser (see origins.py).
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*", TOKEN_HEADER],
)

# Added last so it runs first: a foreign Host or Origin never reaches a route.
app.add_middleware(LocalOnlyMiddleware)


@app.get("/api/health")
def health(nonce: str | None = None) -> dict:
    """Identifies this server. The desktop shell waits for exactly this answer,
    so some other program on the port can't be mistaken for the backend.

    Answering 200 is easy to fake, so the shell also sends a one-off ``nonce``
    and checks the returned proof, which needs this launch's token."""
    if nonce is None:
        return {"app": "quickscope"}
    proof = health_proof(nonce)
    return {"app": "quickscope"} | ({"proof": proof} if proof else {})


app.include_router(sessions.router)
app.include_router(analysis.router)
app.include_router(settings.router)
app.include_router(live.router)
app.include_router(live_layouts.router)
