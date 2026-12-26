"""Settings routes."""

from fastapi import APIRouter, HTTPException

from services import aim_device_cache, settings_store

router = APIRouter(prefix="/api")


@router.get("/settings")
def get_settings():
    return settings_store.load()


@router.put("/settings")
def update_settings(body: dict):
    try:
        saved = settings_store.update(body)
    except settings_store.SettingsError as exc:
        raise HTTPException(400, str(exc))
    if "aim_device_ip" in body:
        # The address the user just saved must decide the next dial, instead
        # of waiting out the one a discovery reply left behind.
        aim_device_cache.forget_device()
    return saved
