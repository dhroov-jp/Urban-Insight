"""Build trustworthy, owner-scoped report snapshots and paginated PDFs."""

from __future__ import annotations

import asyncio
import io
import logging
import sqlite3
from datetime import datetime, timezone
from html import escape
from typing import Any
from uuid import uuid4

from reportlab.graphics.charts.barcharts import VerticalBarChart
from reportlab.graphics.shapes import Drawing
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import (
    KeepTogether,
    PageBreak,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)
from starlette.requests import Request
from fastapi import HTTPException
import httpx

from .. import db
from ..models import ConstructionCheckRequest
from ..routers import construction, lighting
from ..routers.urban import fetch_aqi_observation, fetch_traffic_observation
from ..services.reservoir_service import get_latest_reservoir_snapshot

logger = logging.getLogger("urbaninsight.reports")

MODULE_LABELS = {
    "regional_matrix": "Regional Matrix",
    "population_density": "Population density",
    "crime_indicators": "Crime indicators",
    "lighting": "Nighttime lighting",
    "construction_activity": "Construction monitoring",
    "reservoirs": "Reservoir indicators",
    "urbanpulse": "UrbanPulse civic reports",
}


def _metric(
    metric_id: str,
    name: str,
    value: Any,
    unit: str,
    source: str,
    status: str,
    observed_at: str | None,
    fetched_at: str | None,
    scope: str,
    methodology: str | None = None,
    limitation: str | None = None,
) -> dict[str, Any]:
    return {
        "metric_id": metric_id,
        "metric_name": name,
        "value": value,
        "unit": unit,
        "source": source,
        "status": status,
        "observed_at": observed_at,
        "fetched_at": fetched_at,
        "geographic_scope": scope,
        "methodology": methodology,
        "limitation": limitation,
    }


def _provider_metric(metric_id: str, area: dict[str, Any], response: dict[str, Any]) -> dict[str, Any]:
    now = datetime.now(timezone.utc).isoformat()
    scope = "Selected map point" if area["selection_type"] == "point" else "Polygon centroid point sample; not an area-wide average"
    if metric_id == "traffic":
        value = response.get("congestion_percentage")
        status = "DEMO" if response.get("is_mock") else "ESTIMATED"
        valid = response.get("status") == "ok" and isinstance(value, (int, float))
        return _metric(
            "traffic",
            "Traffic congestion",
            value if valid else None,
            "% congestion",
            response.get("source") or "TomTom Traffic Flow API",
            status if valid else "UNAVAILABLE",
            response.get("observed_at"),
            response.get("fetched_at") or now,
            scope,
            "Derived from current speed compared with free-flow speed." if valid and not response.get("is_mock") else None,
            response.get("message") or ("Deterministic fallback; demo only." if response.get("is_mock") else None),
        )
    value = response.get("aqi")
    valid = response.get("status") == "ok" and isinstance(value, (int, float))
    return _metric(
        "aqi",
        "Air quality index",
        value if valid else None,
        "WAQI AQI points",
        response.get("source") or "World Air Quality Index (WAQI)",
        ("DEMO" if response.get("is_mock") else "LIVE") if valid else "UNAVAILABLE",
        response.get("observed_at"),
        response.get("fetched_at") or now,
        scope,
        limitation=response.get("message") if not valid or response.get("is_mock") else None,
    )


def _lighting_metric(area: dict[str, Any], response: dict[str, Any]) -> dict[str, Any]:
    value = response.get("radiance_value")
    valid = isinstance(value, (int, float)) and response.get("status") in {"ok", "demo"}
    demo = response.get("is_mock") is True or response.get("status") == "demo"
    return _metric(
        "lighting",
        "Nighttime radiance",
        value if valid else None,
        "provider radiance units",
        response.get("source") or "NASA VIIRS Black Marble",
        "DEMO" if demo and valid else "CACHED" if valid else "UNAVAILABLE",
        response.get("date_used"),
        response.get("fetched_at"),
        "Nearest stored grid sample (~500 m satellite resolution)",
        limitation=response.get("message") or ("Seeded sample data." if demo else None),
    )


def _request_for_internal_router(path: str) -> Request:
    return Request({
        "type": "http",
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "server": ("localhost", 80),
        "client": ("127.0.0.1", 0),
        "root_path": "",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": [(b"host", b"localhost")],
    })


async def _area_metrics(area: dict[str, Any], modules: set[str]) -> list[dict[str, Any]]:
    metrics: list[dict[str, Any]] = []
    scope = "Selected map point" if area["selection_type"] == "point" else "Polygon centroid point sample; not an area-wide average"
    requests: list[tuple[str, Any]] = []
    if "regional_matrix" in modules:
        requests.extend([
            ("traffic", fetch_traffic_observation(area["latitude"], area["longitude"])),
            ("aqi", fetch_aqi_observation(area["latitude"], area["longitude"])),
        ])
    if "lighting" in modules:
        request = _request_for_internal_router("/api/lighting/check")
        requests.append(("lighting", asyncio.to_thread(
            lighting.check_lighting,
            request,
            area["latitude"],
            area["longitude"],
        )))
    if "population_density" in modules or "crime_indicators" in modules:
        zone = await asyncio.to_thread(db.get_nearest_zone, area["latitude"], area["longitude"])
        fetched_at = datetime.now(timezone.utc).isoformat()
        if zone:
            if "population_density" in modules:
                metrics.append(_metric(
                    "population_density",
                    "Population density",
                    zone["population_density"],
                    "people/km²",
                    "Seeded Mumbai zone reference data",
                    "DEMO",
                    None,
                    fetched_at,
                    f"Nearest reference zone: {zone['zone_name']}",
                    limitation="The database contains seeded reference values, not a connected population provider.",
                ))
            if "crime_indicators" in modules:
                metrics.append(_metric(
                    "crime_indicators",
                    "Crime indicator",
                    zone["crime_rate"],
                    "incidents (reference rate)",
                    "Seeded Mumbai zone reference data",
                    "DEMO",
                    None,
                    fetched_at,
                    f"Nearest reference zone: {zone['zone_name']}",
                    limitation="The database contains seeded reference values, not an authoritative crime-data provider.",
                ))
        else:
            for metric_id, label, unit in (
                ("population_density", "Population density", "people/km²"),
                ("crime_indicators", "Crime indicator", "incidents (reference rate)"),
            ):
                if (metric_id == "population_density" and metric_id in modules) or (
                    metric_id == "crime_indicators" and metric_id in modules
                ):
                    metrics.append(_metric(
                        metric_id, label, None, unit, "No zone reference available",
                        "UNAVAILABLE", None, fetched_at, scope,
                    ))

    if "construction_activity" in modules:
        metrics.append(await _construction_metric(area))

    if requests:
        results = await asyncio.gather(*(task for _, task in requests), return_exceptions=True)
        for (metric_id, _), result in zip(requests, results):
            if isinstance(result, BaseException):
                logger.warning(
                    "report_metric_failed metric=%s area_id=%s error_type=%s",
                    metric_id,
                    area["id"],
                    type(result).__name__,
                )
                if metric_id == "lighting":
                    metrics.append(_metric(
                        "lighting", "Nighttime radiance", None, "provider radiance units",
                        "NASA VIIRS Black Marble", "UNAVAILABLE", None,
                        datetime.now(timezone.utc).isoformat(), scope,
                        limitation="The existing lighting service did not return a usable reading.",
                    ))
                else:
                    metrics.append(_metric(
                        metric_id,
                        "Traffic congestion" if metric_id == "traffic" else "Air quality index",
                        None,
                        "% congestion" if metric_id == "traffic" else "WAQI AQI points",
                        "TomTom Traffic Flow API" if metric_id == "traffic" else "World Air Quality Index (WAQI)",
                        "UNAVAILABLE",
                        None,
                        datetime.now(timezone.utc).isoformat(),
                        scope,
                        limitation="The provider request failed.",
                    ))
            elif metric_id == "lighting":
                metrics.append(_lighting_metric(area, result.model_dump()))
            else:
                metrics.append(_provider_metric(metric_id, area, result))
    return metrics


async def _construction_metric(area: dict[str, Any]) -> dict[str, Any]:
    now = datetime.now(timezone.utc).isoformat()
    if area["selection_type"] != "polygon" or not area.get("boundary"):
        return _metric(
            "construction_activity", "Construction activity score", None, "score (0–100)",
            "Copernicus Sentinel-2", "UNAVAILABLE", None, now, "Requires a selected polygon",
            limitation="Construction monitoring requires an explicit polygon boundary; point locations are not expanded into areas.",
        )
    try:
        request_payload = ConstructionCheckRequest(aoi=area["boundary"])
        response = await asyncio.wait_for(
            construction.check_construction_activity(
                request_payload,
                _request_for_internal_router("/api/construction/check"),
            ),
            timeout=65,
        )
    except (
        TimeoutError,
        ValueError,
        HTTPException,
        sqlite3.Error,
        httpx.HTTPError,
        construction.sh.SentinelHubError,
    ) as error:
        logger.warning(
            "report_construction_failed area_id=%s error_type=%s",
            area["id"],
            type(error).__name__,
        )
        return _metric(
            "construction_activity", "Construction activity score", None, "score (0–100)",
            "Copernicus Sentinel-2", "UNAVAILABLE", None, now, "Selected polygon",
            limitation="The existing construction service did not return a usable report.",
        )
    if response.status != "ok":
        return _metric(
            "construction_activity", "Construction activity score", None, "score (0–100)",
            "Copernicus Sentinel-2", "UNAVAILABLE",
            response.after_scene.date if response.after_scene else None,
            now, "Selected polygon", limitation=response.message,
        )
    value = response.stats.change_area_pct_of_aoi if response.stats else response.score
    return _metric(
        "construction_activity",
        "Detected built-up change" if response.stats else "Construction activity score",
        value,
        "% of polygon changed" if response.stats else "score (0–100)",
        "Copernicus Sentinel-2",
        "CACHED" if response.cached else "LIVE",
        response.after_scene.date if response.after_scene else None,
        now,
        "Selected polygon",
        "Sentinel-2 NDBI change detection against the selected baseline scenes.",
        response.message,
    )


def _summary(report: dict[str, Any]) -> str:
    metrics = [
        metric
        for area in report["areas"]
        for metric in area["metrics"]
    ]
    statuses = {status: sum(metric["status"] == status for metric in metrics) for status in (
        "LIVE", "CACHED", "ESTIMATED", "DEMO", "UNAVAILABLE"
    )}
    notes: list[str] = []
    available = sum(metric["value"] is not None for metric in metrics)
    if not metrics:
        notes.append("No metric observations were selected.")
    else:
        notes.append(f"{available} of {len(metrics)} requested metric observations returned a usable value.")
    if statuses["DEMO"]:
        notes.append(f"{statuses['DEMO']} result(s) are DEMO data and must not be interpreted as provider observations.")
    if statuses["UNAVAILABLE"]:
        notes.append(f"{statuses['UNAVAILABLE']} result(s) are unavailable; they are not represented as zero.")
    if statuses["CACHED"]:
        notes.append(f"{statuses['CACHED']} result(s) are cached/stored observations; see the original observation date and fetch time.")
    notes.append("These observations describe association only; they do not establish causes or official recommendations.")
    return " ".join(notes)


async def build_report_snapshot(configuration: dict[str, Any], owner_id: str) -> dict[str, Any]:
    now = datetime.now(timezone.utc).isoformat()
    modules = set(configuration["modules"])
    areas = configuration["areas"]
    tasks = [_area_metrics(area, modules) for area in areas]
    area_metrics = await asyncio.gather(*tasks)
    report_areas = [
        {
            "id": area["id"],
            "name": area["name"],
            "latitude": area["latitude"],
            "longitude": area["longitude"],
            "selection_type": area["selection_type"],
            "boundary": area.get("boundary"),
            "metrics": metrics,
        }
        for area, metrics in zip(areas, area_metrics)
    ]

    sections: list[dict[str, Any]] = []
    if "reservoirs" in modules:
        try:
            snapshot = await asyncio.wait_for(get_latest_reservoir_snapshot(), timeout=20)
            source_status = str(snapshot.get("sourceStatus", "unavailable")).upper()
            status = source_status if source_status in {"LIVE", "CACHED"} else "UNAVAILABLE"
            sections.append({
                "module": "reservoirs",
                "title": MODULE_LABELS["reservoirs"],
                "status": status,
                "source": snapshot.get("source") or "BMC Hydraulic Engineer's Department",
                "observed_at": snapshot.get("lastUpdated"),
                "fetched_at": now,
                "geographic_scope": "Mumbai's seven municipal supply reservoirs",
                "summary": snapshot.get("error"),
                "items": [
                    {
                        "name": reading.get("reservoirName"),
                        "value": reading.get("percentage"),
                        "unit": "% useful storage",
                        "status": status,
                        "observed_at": reading.get("lastUpdated") or snapshot.get("lastUpdated"),
                    }
                    for reading in snapshot.get("readings", [])
                ],
                "limitation": "Reservoir indicators are Mumbai-wide and are not assigned to unrelated selected areas.",
            })
        except (TimeoutError, ValueError, OSError) as error:
            logger.warning("report_reservoir_failed error_type=%s", type(error).__name__)
            sections.append({
                "module": "reservoirs", "title": MODULE_LABELS["reservoirs"],
                "status": "UNAVAILABLE", "source": "BMC reservoir snapshot",
                "observed_at": None, "fetched_at": now,
                "geographic_scope": "Mumbai's seven municipal supply reservoirs",
                "summary": None, "items": [],
                "limitation": "The current reservoir service did not return a valid snapshot.",
            })

    if "urbanpulse" in modules:
        reports: dict[str, dict[str, Any]] = {}
        for area in areas:
            rows, _ = await asyncio.to_thread(
                db.query_community_reports,
                "urbanpulse",
                100,
                nearby=(area["latitude"], area["longitude"], 10),
            )
            for row in rows:
                reports.setdefault(row["id"], row)
        sections.append({
            "module": "urbanpulse",
            "title": MODULE_LABELS["urbanpulse"],
            "status": "CACHED",
            "source": "UrbanPulse community-submitted reports",
            "observed_at": None,
            "fetched_at": now,
            "geographic_scope": "Visible community reports within 10 km of selected area points",
            "summary": f"{len(reports)} community-submitted report(s) found." if reports else "No matching reports were found.",
            "items": [
                {
                    "title": row["title"],
                    "category": row["category"],
                    "location_name": row.get("location_name"),
                    "latitude": row["latitude"],
                    "longitude": row["longitude"],
                    "status": row["status"],
                    "created_at": row["created_at"],
                    "support_count": row["support_count"],
                    "origin": "community-submitted",
                }
                for row in reports.values()
            ],
            "limitation": "Reports are user-submitted and are not official municipal verification. Support counts are community actions, not incident validation.",
        })

    selected_names = ", ".join(area["name"] for area in areas) or "No selected areas"
    report = {
        "id": str(uuid4()),
        "title": configuration["title"].strip(),
        "description": (configuration.get("description") or "").strip(),
        "generated_at": now,
        "area_summary": selected_names,
        "modules": configuration["modules"],
        "areas": report_areas,
        "sections": sections,
        "summary": "",
        "data_quality": {},
        "report_kind": "UrbanInsight analysis; not an official government document.",
    }
    all_metrics = [metric for area in report_areas for metric in area["metrics"]]
    statuses = ["LIVE", "CACHED", "ESTIMATED", "DEMO", "UNAVAILABLE"]
    report["data_quality"] = {
        status: sum(metric["status"] == status for metric in all_metrics)
        + sum(section["status"] == status for section in sections)
        for status in statuses
    }
    report["summary"] = _summary(report)
    return report


def _paragraph(text: Any, style: ParagraphStyle) -> Paragraph:
    return Paragraph(escape(str(text if text is not None else "Unavailable")).replace("\n", "<br/>"), style)


def build_pdf(report: dict[str, Any]) -> bytes:
    output = io.BytesIO()
    document = SimpleDocTemplate(
        output,
        pagesize=A4,
        rightMargin=16 * mm,
        leftMargin=16 * mm,
        topMargin=18 * mm,
        bottomMargin=18 * mm,
        title=report["title"],
        author="UrbanInsight",
        pageCompression=1,
    )
    base = getSampleStyleSheet()
    styles = {
        "cover": ParagraphStyle(
            "ReportCover", parent=base["Title"], fontName="Helvetica-Bold",
            fontSize=24, leading=29, textColor=colors.HexColor("#087f5b"),
            alignment=TA_CENTER, spaceAfter=12,
        ),
        "subtitle": ParagraphStyle(
            "ReportSubtitle", parent=base["Normal"], fontSize=10,
            leading=15, textColor=colors.HexColor("#475569"), alignment=TA_CENTER,
        ),
        "section": ParagraphStyle(
            "ReportSection", parent=base["Heading2"], fontName="Helvetica-Bold",
            fontSize=14, leading=18, textColor=colors.HexColor("#087f5b"),
            spaceBefore=10, spaceAfter=8, keepWithNext=True,
        ),
        "body": ParagraphStyle("ReportBody", parent=base["BodyText"], fontSize=9, leading=13, spaceAfter=5),
        "small": ParagraphStyle("ReportSmall", parent=base["BodyText"], fontSize=7.5, leading=10),
        "metric": ParagraphStyle("ReportMetric", parent=base["BodyText"], fontSize=8, leading=11),
    }
    story: list[Any] = [
        Spacer(1, 25 * mm),
        _paragraph("URBANINSIGHT", styles["cover"]),
        _paragraph("URBAN ANALYSIS REPORT", styles["section"]),
        Spacer(1, 6 * mm),
        _paragraph(report["title"], styles["cover"]),
    ]
    if report.get("description"):
        story.append(_paragraph(report["description"], styles["subtitle"]))
    story.extend([
        Spacer(1, 8 * mm),
        _paragraph(f"Selected areas: {report['area_summary']}", styles["subtitle"]),
        _paragraph(f"Generated: {report['generated_at']} (UTC)", styles["subtitle"]),
        _paragraph(report["report_kind"], styles["subtitle"]),
        PageBreak(),
        _paragraph("Executive summary", styles["section"]),
        _paragraph(report["summary"], styles["body"]),
        _paragraph("Data quality", styles["section"]),
    ])
    quality_rows = [["Status", "Observations"]] + [
        [status, str(count)] for status, count in report["data_quality"].items()
    ]
    story.append(_table(quality_rows, styles["small"], widths=[60 * mm, 95 * mm]))
    story.append(_paragraph("Geographic overview", styles["section"]))
    overview = [["Area", "Selection", "Coordinates / scope"]]
    for area in report["areas"]:
        scope = f"{area['latitude']:.5f}, {area['longitude']:.5f}"
        if area["selection_type"] == "polygon":
            scope += " · polygon centroid sample"
        overview.append([area["name"], area["selection_type"], scope])
    if len(overview) == 1:
        overview.append(["No selected areas", "—", "—"])
    story.append(_table(overview, styles["small"], widths=[45 * mm, 30 * mm, 80 * mm]))
    story.append(Spacer(1, 3 * mm))
    story.append(_paragraph(
        "Map preview unavailable in PDF export. Coordinates and selection scope are provided above; no map image was generated.",
        styles["small"],
    ))

    story.append(_paragraph("Metric analysis", styles["section"]))
    for area in report["areas"]:
        story.append(_paragraph(area["name"], styles["section"]))
        rows = [["Metric", "Value", "Status", "Source / observation / scope"]]
        for metric in area["metrics"]:
            value = "Unavailable" if metric["value"] is None else f"{metric['value']} {metric['unit']}"
            provenance = f"{metric['source']} · {metric['observed_at'] or 'observation date unavailable'} · {metric['geographic_scope']}"
            rows.append([
                metric["metric_name"],
                value,
                metric["status"],
                _paragraph(provenance, styles["small"]),
            ])
        if len(rows) == 1:
            rows.append(["No metrics selected", "—", "UNAVAILABLE", "—"])
        story.append(_table(rows, styles["small"], widths=[35 * mm, 33 * mm, 22 * mm, 65 * mm]))
        for metric in area["metrics"]:
            details = []
            if metric.get("methodology"):
                details.append(f"Methodology: {metric['methodology']}")
            if metric.get("limitation"):
                details.append(f"Limitation: {metric['limitation']}")
            if metric.get("status") == "CACHED":
                details.append(f"Last fetched: {metric['fetched_at'] or 'Unavailable'}")
            if details:
                story.append(_paragraph(f"{metric['metric_name']}: {' '.join(details)}", styles["small"]))

    _append_comparison_charts(story, report, styles)
    for section in report["sections"]:
        story.append(_paragraph(section["title"], styles["section"]))
        story.append(_paragraph(f"Status: {section['status']} · Source: {section['source']}", styles["body"]))
        story.append(_paragraph(
            f"Geographic scope: {section['geographic_scope']} · Observed: {section['observed_at'] or 'Unavailable'} · Fetched: {section['fetched_at'] or 'Unavailable'}",
            styles["small"],
        ))
        if section.get("summary"):
            story.append(_paragraph(section["summary"], styles["body"]))
        if section["module"] == "reservoirs" and section["items"]:
            rows = [["Reservoir", "Useful storage", "Observation", "Status"]]
            rows.extend([[item["name"], f"{item['value']} {item['unit']}", item["observed_at"] or "Unavailable", item["status"]] for item in section["items"]])
            story.append(_table(rows, styles["small"], widths=[42 * mm, 38 * mm, 45 * mm, 30 * mm]))
        if section["module"] == "urbanpulse" and section["items"]:
            rows = [["Report", "Category / status", "Location", "Submitted / supports"]]
            for item in section["items"]:
                location = item["location_name"] or f"{item['latitude']:.5f}, {item['longitude']:.5f}"
                rows.append([
                    _paragraph(item["title"], styles["small"]),
                    f"{item['category']} / {item['status']}",
                    location,
                    f"{item['created_at']} / {item['support_count']}",
                ])
            story.append(_table(rows, styles["small"], widths=[43 * mm, 38 * mm, 38 * mm, 36 * mm]))
        if section.get("limitation"):
            story.append(_paragraph(f"Limitation: {section['limitation']}", styles["small"]))

    story.append(_paragraph("Data sources and limitations", styles["section"]))
    source_rows = [["Source", "Status", "Observed", "Fetch time", "Scope / limitation"]]
    for area in report["areas"]:
        for metric in area["metrics"]:
            source_rows.append([
                metric["source"],
                metric["status"],
                metric["observed_at"] or "Unavailable",
                metric["fetched_at"] or "Unavailable",
                _paragraph(metric["geographic_scope"] + (f" · {metric['limitation']}" if metric.get("limitation") else ""), styles["small"]),
            ])
    for section in report["sections"]:
        source_rows.append([
            section["source"],
            section["status"],
            section["observed_at"] or "Unavailable",
            section["fetched_at"] or "Unavailable",
            _paragraph(section["geographic_scope"] + (f" · {section['limitation']}" if section.get("limitation") else ""), styles["small"]),
        ])
    if len(source_rows) == 1:
        source_rows.append(["No source observations", "UNAVAILABLE", "—", "—", "No metrics were selected."])
    story.append(_table(source_rows, styles["small"], widths=[32 * mm, 22 * mm, 32 * mm, 32 * mm, 37 * mm]))

    def page_footer(canvas, doc):
        canvas.saveState()
        canvas.setStrokeColor(colors.HexColor("#d1d5db"))
        canvas.line(16 * mm, 14 * mm, A4[0] - 16 * mm, 14 * mm)
        canvas.setFont("Helvetica", 7)
        canvas.setFillColor(colors.HexColor("#64748b"))
        canvas.drawString(16 * mm, 9 * mm, "UrbanInsight · Not an official government document")
        canvas.drawRightString(A4[0] - 16 * mm, 9 * mm, f"Page {doc.page}")
        canvas.restoreState()

    document.build(story, onFirstPage=page_footer, onLaterPages=page_footer)
    return output.getvalue()


def _table(rows: list[list[Any]], style: ParagraphStyle, widths: list[float]) -> Table:
    converted = []
    for row_index, row in enumerate(rows):
        converted.append([
            cell if isinstance(cell, (Paragraph, Table, Drawing)) else _paragraph(cell, style)
            for cell in row
        ])
    table = Table(converted, colWidths=widths, repeatRows=1, splitByRow=1, hAlign="LEFT")
    table.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0b6b4d")),
        ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
        ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
        ("BACKGROUND", (0, 1), (-1, -1), colors.HexColor("#f8fafc")),
        ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor("#cbd5e1")),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 5),
        ("RIGHTPADDING", (0, 0), (-1, -1), 5),
        ("TOPPADDING", (0, 0), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
    ]))
    return table


def _append_comparison_charts(story: list[Any], report: dict[str, Any], styles: dict[str, ParagraphStyle]) -> None:
    if len(report["areas"]) < 2:
        return
    common_ids = set.intersection(*(
        {metric["metric_id"] for metric in area["metrics"]} for area in report["areas"]
    )) if report["areas"] else set()
    charts = []
    for metric_id in sorted(common_ids):
        values = []
        units = set()
        eligible = True
        for area in report["areas"]:
            metric = next(item for item in area["metrics"] if item["metric_id"] == metric_id)
            units.add(metric["unit"])
            if metric["value"] is None or metric["status"] == "UNAVAILABLE":
                eligible = False
            else:
                values.append(float(metric["value"]))
        if not eligible or len(units) != 1 or len(values) != len(report["areas"]):
            continue
        chart = VerticalBarChart()
        chart.x = 45
        chart.y = 25
        chart.width = 405
        chart.height = 140
        chart.data = [values]
        chart.categoryAxis.categoryNames = [area["name"][:16] for area in report["areas"]]
        chart.categoryAxis.labels.angle = 25
        chart.valueAxis.labelTextFormat = "%.0f"
        chart.valueAxis.forceZero = True
        chart.bars[0].fillColor = colors.HexColor("#10b981")
        chart.barLabelFormat = "%.1f"
        chart.barLabels.fontSize = 7
        drawing = Drawing(470, 195)
        drawing.add(chart)
        label = next(metric["metric_name"] for metric in report["areas"][0]["metrics"] if metric["metric_id"] == metric_id)
        unit = next(iter(units))
        charts.append(KeepTogether([
            _paragraph(f"{label} comparison ({unit}) · selected point/centroid samples", styles["section"]),
            _paragraph("Source status is shown in the metric table; numeric values are compared only for the same metric and unit.", styles["small"]),
            drawing,
        ]))
    if charts:
        story.append(_paragraph("Compatible comparisons", styles["section"]))
        story.extend(charts)
