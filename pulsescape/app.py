"""The HTTPS server: phone page, PC viewer, and their WebSockets."""

from __future__ import annotations

import asyncio
import contextlib
import mimetypes

from fastapi import FastAPI, Request, WebSocket
from fastapi.staticfiles import StaticFiles

from . import config
from .hub import HUB
from .scans import cleanup_incoming, router as scans_router
from .sources.kept import router as kept_router
from .sources.live import handle_phone

# Windows guesses file types from the registry, which can say .js is
# "text/plain". Browsers refuse to run module scripts served that way, and
# WebAssembly needs application/wasm. Set them explicitly.
for _ext, _mime in {
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".wasm": "application/wasm",
    ".json": "application/json",
    ".task": "application/octet-stream",
}.items():
    mimetypes.add_type(_mime, _ext)


@contextlib.asynccontextmanager
async def lifespan(app: FastAPI):
    # While the server runs, update the PC viewers a few times a second.
    task = asyncio.create_task(HUB.run())
    try:
        yield
    finally:
        task.cancel()
        await HUB.shutdown()


def create_app() -> FastAPI:
    app = FastAPI(title="Pulsescape", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    @app.websocket("/ws/phone")
    async def phone_socket(ws: WebSocket):
        await handle_phone(ws)

    @app.websocket("/ws/viewer")
    async def viewer_socket(ws: WebSocket):
        await HUB.viewer(ws)

    @app.get("/api/recordings")
    def recordings() -> list[dict]:
        """Recorded sessions, newest first, for the viewer's replay list."""
        from .recording.reader import list_recordings

        items = [r.summary() for r in reversed(list_recordings())]
        for item in items:
            item["size_mb"] = round(item["size_mb"], 1)
        return items

    @app.get("/api/baselines/{name}")
    def baseline(name: str):
        """One saved baseline with its map, for the viewer's "before" face (before and after)."""
        from fastapi.responses import JSONResponse

        from .baseline import load_baseline

        try:
            return load_baseline(name)
        except FileNotFoundError:
            return JSONResponse({"error": f"no baseline called {name!r}"}, status_code=404)
        except ValueError as err:  # not a plain name, or a file that is not a usable baseline
            return JSONResponse({"error": str(err)}, status_code=400)

    # Sessions the phone kept for itself while it had no PC, handed over afterwards (sources/kept.py).
    app.include_router(kept_router)
    # 3D scans of your face for the viewer's "my scan" shape (scans.py).
    cleanup_incoming()
    app.include_router(scans_router)

    @app.middleware("http")
    async def no_cache(request: Request, call_next):
        response = await call_next(request)
        # Development server: without this, iPhone Safari keeps running an old
        # copy of the phone page's JavaScript after it has been edited.
        response.headers["Cache-Control"] = "no-store"
        return response

    # Definitions shared by the phone and server (patches.json, canonical face).
    app.mount("/shared", StaticFiles(directory=config.SHARED_DIR), name="shared")
    # Everything under web/ is served as static files, last so API/WebSocket
    # routes added above take priority. html=True maps /phone/ to
    # web/phone/index.html (and redirects /phone to /phone/).
    app.mount("/", StaticFiles(directory=config.WEB_DIR, html=True), name="web")
    return app


def check_port_free(port: int) -> None:
    """Refuse to start if a server (often a leftover Pulsescape) already answers on this port."""
    import socket

    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            pass
    except OSError:
        return  # nothing listening: good
    raise SystemExit(
        f"Port {port} is already in use, probably by an earlier Pulsescape server still running.\n"
        f"Find it:  netstat -ano | findstr :{port}   then stop it:  taskkill /PID <pid> /F"
    )


def serve(port: int = config.HTTPS_PORT) -> None:
    """Start the HTTPS server on all network interfaces."""
    import uvicorn

    from .certs import check_certificate

    from .vendor import vendor_problem

    check_port_free(port)
    info = check_certificate()
    ip = info["ips"][0]
    problem = vendor_problem()
    if problem:
        print("\nWARNING: " + problem)
    print("\nPulsescape server")
    print(f"  On the iPhone, in Safari:  https://{ip}:{port}/")
    print(f"  On this PC:                https://localhost:{port}/")
    print("  The page lists the ways in: measure, the live map, send a 3D scan.\n")
    uvicorn.run(
        create_app(),
        host="0.0.0.0",
        port=port,
        ssl_certfile=str(config.CERT_FILE),
        ssl_keyfile=str(config.KEY_FILE),
        log_level="info",
    )
