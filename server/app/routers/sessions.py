"""Backend-issued anonymous visit session endpoint."""

from fastapi import APIRouter, Request, Response

from .. import db
from ..config import settings
from ..security import enforce_rate_limit

router = APIRouter(prefix="/api", tags=["anonymous-sessions"])


@router.post("/anonymous-session", status_code=201)
def create_anonymous_session(request: Request, response: Response):
    enforce_rate_limit(
        request,
        "anonymous_session",
        settings.RATE_LIMIT_ANONYMOUS_SESSIONS_PER_MINUTE,
        60,
    )
    session = db.create_anonymous_session(settings.ANONYMOUS_SESSION_TTL_HOURS)
    response.headers["Cache-Control"] = "no-store"
    return {
        "session_id": session["session_id"],
        "display_id": session["display_id"],
        "created_at": session["created_at"],
        "expires_at": session["expires_at"],
    }
