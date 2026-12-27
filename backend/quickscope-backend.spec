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

from pathlib import Path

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
        # Arrow Flight and S3 are the only pyarrow features that are not
        # wired into the core extension; nothing here uses either (see
        # _SEPARABLE_ARROW_LIBS).
        "pyarrow.flight",
        "pyarrow._flight",
        "pyarrow._s3fs",
        # Nothing here uses DataFrames, but pyarrow imports pandas whenever it
        # is installed, which slows every fresh process. This keeps a build
        # machine that has pandas from shipping it; pyarrow works without it.
        "pandas",
        # Build-time deps of libxrk (Cython) and PyInstaller (setuptools):
        # never imported at runtime, but they pull large graphs into Analysis.
        "Cython",
        "setuptools",
    ],
    noarchive=False,
    optimize=0,
)

# Excluding the modules above is not enough: pyarrow's hook copies every shared
# library in the package, whether or not anything imports it, and libarrow_flight
# (29 MB), libarrow_s3 (16 MB) and libarrow_python_flight are 46 MB of the
# installer. They are also all that can go: pyarrow's core extension is linked
# against libarrow_compute, libarrow_acero, libarrow_dataset and
# libarrow_substrait, so dropping any of those leaves a backend that cannot
# import pyarrow at all.
#
# Matched without the "lib" prefix, which Windows builds do not carry. Both
# lists: the hook puts each library in the package and a symlink to it at the
# top level, and dropping only the first leaves the link pointing at nothing.
_SEPARABLE_ARROW_LIBS = ("arrow_flight", "arrow_python_flight", "arrow_s3")


def _is_separable(entry) -> bool:
    return Path(entry[0]).name.removeprefix("lib").startswith(_SEPARABLE_ARROW_LIBS)


a.binaries = [entry for entry in a.binaries if not _is_separable(entry)]
a.datas = [entry for entry in a.datas if not _is_separable(entry)]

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
