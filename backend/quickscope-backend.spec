# PyInstaller spec for QuickScope backend
#
# Usage (from the `backend/` directory):
#   pyinstaller quickscope-backend.spec --noconfirm
#
# Produces: ./dist/quickscope-backend/
#   - quickscope-backend (executable)
#   - _internal/         (python stdlib + libxrk + pyarrow + ...)

# ruff: noqa
# pyright: ignore
# type: ignore

from PyInstaller.utils.hooks import collect_all, collect_submodules, copy_metadata

# libxrk's parser is a compiled extension that PyInstaller can't trace into,
# so bundle the package wholesale. pyarrow is covered by the
# pyinstaller-hooks-contrib hook, which also leaves out pyarrow.tests; its
# dist-info is copied so its Apache-2.0 LICENSE and NOTICE ship with it.
libxrk_datas, libxrk_binaries, libxrk_hidden = collect_all("libxrk")
pyarrow_metadata = copy_metadata("pyarrow")

# uvicorn discovers protocols/loops/lifespan impls dynamically
uvicorn_hidden = collect_submodules("uvicorn")

hiddenimports = libxrk_hidden + uvicorn_hidden

# Packaged desktop builds use libxrk only. The MatLabXRK DLL is for local dev /
# Windows CI tests (backend/vendor); do not ship it in PyInstaller output.

a = Analysis(
    ["entry.py"],
    pathex=[],
    binaries=libxrk_binaries,
    datas=libxrk_datas + pyarrow_metadata,
    hiddenimports=hiddenimports,
    hookspath=[],
    runtime_hooks=[],
    excludes=[
        # Trim unused GUI stdlib; keep pydoc because pyarrow's vendored
        # docscrape imports it at module load.
        "tkinter",
    ],
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="quickscope-backend",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="quickscope-backend",
)
