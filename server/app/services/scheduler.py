import logging
from uuid import uuid4
from collections.abc import Awaitable, Callable
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from .. import db
from .reservoir_service import refresh_reservoir_snapshot
from .blackmarble import fetch_and_process_latest_lighting
from .alert_evaluator import run_scheduled_alert_evaluation
from ..config import settings

logger = logging.getLogger("urbaninsight.scheduler")

scheduler = AsyncIOScheduler(timezone="Asia/Kolkata")

async def _run_leased_job(
    job_name: str,
    lease_seconds: int,
    operation: Callable[[], Awaitable[object]],
) -> None:
    token = str(uuid4())
    if not db.acquire_scheduled_job_lease(job_name, token, lease_seconds=lease_seconds):
        logger.info("scheduled_job_skipped job=%s reason=lease_held", job_name)
        return
    try:
        await operation()
    except Exception as error:
        logger.error(
            "scheduled_job_failed job=%s error_type=%s",
            job_name,
            type(error).__name__,
        )
    finally:
        db.release_scheduled_job_lease(job_name, token)

async def scheduled_scrape_job():
    async def refresh():
        snapshot = await refresh_reservoir_snapshot()
        logger.info("reservoir_refresh_complete source_status=%s", snapshot.get("sourceStatus"))

    await _run_leased_job("reservoir_refresh", 3600, refresh)

async def scheduled_lighting_job():
    await _run_leased_job(
        "lighting_refresh",
        7200,
        fetch_and_process_latest_lighting,
    )

async def scheduled_saved_location_alert_job():
    await run_scheduled_alert_evaluation()

def start_scheduler():
    if not settings.ENABLE_SCHEDULER:
        logger.info("scheduler_disabled")
        return
    if scheduler.running:
        return
    scheduler.add_job(scheduled_scrape_job, 'cron', hour=6, minute=15, id='reservoir_scrape_job', replace_existing=True)
    scheduler.add_job(scheduled_lighting_job, 'cron', hour=6, minute=30, id='lighting_scrape_job', replace_existing=True)
    scheduler.add_job(
        scheduled_saved_location_alert_job,
        'interval',
        minutes=settings.ALERT_EVALUATION_INTERVAL_MINUTES,
        id='saved_location_alert_job',
        replace_existing=True,
        max_instances=1,
        coalesce=True,
        misfire_grace_time=60,
    )
    scheduler.start()
    logger.info(
        "scheduler_started reservoir_daily=06:15 lighting_daily=06:30 alert_interval_minutes=%d",
        settings.ALERT_EVALUATION_INTERVAL_MINUTES,
    )

def shutdown_scheduler():
    if scheduler.running:
        scheduler.shutdown(wait=False)
        logger.info("scheduler_stopped")
