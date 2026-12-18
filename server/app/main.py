import logging
import re
import time
import sqlite3
from uuid import uuid4
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from .config import settings
from . import db
from .logging_config import configure_logging
from .routers import construction, reservoirs, urban, lighting, travel, community, saved_locations, reports, sessions
from .services.scheduler import start_scheduler, shutdown_scheduler
from .services.http_client import close_shared_client, open_shared_client

configure_logging()
logger = logging.getLogger("urbaninsight.api")

@asynccontextmanager
async def lifespan(_app: FastAPI):
    await open_shared_client()
    try:
        start_scheduler()
        yield
    finally:
        shutdown_scheduler()
        await close_shared_client()

app = FastAPI(
    title="UrbanInsight — Urban Operations & Water Security API",
    description="Sentinel-2 change detection and reservoir water stock tracking.",
    version="0.2.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "X-Request-ID", "X-UrbanInsight-Session-ID"],
)

@app.middleware("http")
async def operational_middleware(request: Request, call_next):
    supplied_request_id = request.headers.get("X-Request-ID", "")
    request_id = supplied_request_id if re.fullmatch(r"[A-Za-z0-9._-]{1,80}", supplied_request_id) else str(uuid4())
    request.state.request_id = request_id
    started = time.monotonic()
    try:
        response = await call_next(request)
    except Exception as exc:
        logger.error(
            "request_failed request_id=%s method=%s path=%s error_type=%s",
            request_id,
            request.method,
            request.url.path,
            type(exc).__name__,
        )
        response = JSONResponse(
            status_code=500,
            content={"detail": {"code": "INTERNAL_ERROR", "message": "An internal server error occurred."}},
        )
    response.headers["X-Request-ID"] = request_id
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Content-Security-Policy"] = "frame-ancestors 'none'"
    logger.info(
        "request_complete request_id=%s method=%s path=%s status=%s duration_ms=%d",
        request_id,
        request.method,
        request.url.path,
        response.status_code,
        int((time.monotonic() - started) * 1000),
    )
    return response

@app.exception_handler(RequestValidationError)
async def request_validation_error(request: Request, exc: RequestValidationError):
    errors = [
        {"loc": error.get("loc", []), "msg": error.get("msg", "Invalid input"), "type": error.get("type", "value_error")}
        for error in exc.errors()
    ]
    logger.warning(
        "request_validation_failed request_id=%s path=%s error_count=%d",
        getattr(request.state, "request_id", "unknown"),
        request.url.path,
        len(errors),
    )
    return JSONResponse(status_code=422, content={"detail": errors})

@app.exception_handler(StarletteHTTPException)
async def safe_http_error(request: Request, exc: StarletteHTTPException):
    if exc.status_code >= 400:
        logger.warning(
            "http_error request_id=%s path=%s status=%s",
            getattr(request.state, "request_id", "unknown"),
            request.url.path,
            exc.status_code,
        )
    detail = exc.detail
    if exc.status_code >= 500:
        if exc.status_code in {502, 503, 504}:
            detail = {"code": "PROVIDER_UNAVAILABLE", "message": "A required service is temporarily unavailable."}
        else:
            detail = {"code": "INTERNAL_ERROR", "message": "An internal server error occurred."}
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": detail},
        headers=exc.headers,
    )

Path(settings.THUMBNAIL_DIR).mkdir(parents=True, exist_ok=True)
app.mount("/static/thumbnails", StaticFiles(directory=settings.THUMBNAIL_DIR), name="thumbnails")

app.include_router(construction.router)
app.include_router(reservoirs.router)
app.include_router(urban.router, prefix="/api")
app.include_router(lighting.router, prefix="/api/lighting")
app.include_router(travel.router)
app.include_router(community.router)
app.include_router(saved_locations.router)
app.include_router(reports.router)
app.include_router(sessions.router)

@app.get("/health")
@app.get("/api/health")
def health():
    return {"status": "ok"}

@app.get("/ready")
@app.get("/api/ready")
def readiness(request: Request):
    try:
        db.check_database()
    except (OSError, sqlite3.Error) as error:
        logger.error(
            "readiness_failed request_id=%s dependency=database error_type=%s",
            getattr(request.state, "request_id", "unknown"),
            type(error).__name__,
        )
        return JSONResponse(
            status_code=503,
            content={"status": "not_ready", "dependency": "database"},
        )
    return {"status": "ready"}
