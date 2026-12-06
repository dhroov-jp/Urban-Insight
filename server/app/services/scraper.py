import re
import logging
from bs4 import BeautifulSoup
from urllib.parse import urljoin
from .http_client import get_http_client

logger = logging.getLogger("urbaninsight.scraper")

LAKE_MAPPINGS = {
    'upper vaitarna': 'Upper Vaitarna',
    'modak sagar': 'Modak Sagar',
    'tansa': 'Tansa',
    'middle vaitarna': 'Middle Vaitarna',
    'bhatsa': 'Bhatsa',
    'vihar': 'Vihar',
    'tulsi': 'Tulsi'
}

FALLBACK_LAKE_IDS = {
    "upper_vaitarna": "Upper Vaitarna",
    "modak_sagar": "Modak Sagar",
    "tansa": "Tansa",
    "middle_vaitarna": "Middle Vaitarna",
    "bhatsa": "Bhatsa",
    "vehar": "Vihar",
    "tulsi": "Tulsi",
}


async def scrape_lake_readings_fallback(source_url: str) -> dict:
    """Read the current BMC-attributed mirror's embedded daily report data."""
    headers = {"User-Agent": "UrbanInsight/1.0"}
    async with get_http_client(timeout=30.0, follow_redirects=True) as client:
        page = (await client.get(source_url, headers=headers, timeout=30.0, follow_redirects=True)).text
        soup = BeautifulSoup(page, "html.parser")
        script = next(
            (tag.get("src") for tag in soup.find_all("script") if tag.get("src") and "assets/" in tag.get("src")),
            None,
        )
        if not script:
            raise ValueError("Fallback report did not expose a data bundle")
        bundle = (
            await client.get(
                urljoin(source_url, script),
                headers=headers,
                timeout=30.0,
                follow_redirects=True,
            )
        ).text

    updated_meta = soup.find("meta", attrs={"property": "og:updated_time"})
    date_match = re.search(
        r"(20\d{2}-\d{2}-\d{2})",
        updated_meta.get("content", "") if updated_meta else "",
    )
    if not date_match:
        date_match = re.search(r"(20\d{2}-\d{2}-\d{2})", bundle)
    if not date_match:
        raise ValueError("Fallback report did not include a report date")

    readings = []
    for lake_id, name in FALLBACK_LAKE_IDS.items():
        matches = re.findall(
            rf"id:`{re.escape(lake_id)}`,percentFull:([0-9.]+),usefulContentMl:([0-9]+)",
            bundle,
        )
        if not matches:
            raise ValueError(f"Fallback report is missing {name}")
        percent, content = matches[-1]
        readings.append({
            "lake_name": name,
            "percent_stock": float(percent),
            "content_ml": float(content),
            "rainfall_mm_24hr": 0.0,
        })

    return {
        "readings": readings,
        "date": date_match.group(1),
        "source_url": source_url,
        "source": "BMC-attributed daily report mirror",
    }

async def scrape_lake_readings(source_url: str) -> dict:
    """
    Modular scraper that fetches reservoir data from a source URL and parses it.
    Tolerates missing days (logs and handles gracefully).
    """
    logger.info("Fetching lake stock data from configured provider")
    try:
        headers = {
            "Accept": "text/html,application/xhtml+xml",
            "User-Agent": "UrbanInsight/1.0",
        }
        async with get_http_client(timeout=30.0, follow_redirects=True) as client:
            resp = await client.get(
                source_url,
                headers=headers,
                timeout=30.0,
                follow_redirects=True,
            )
            resp.raise_for_status()
            content_type = resp.headers.get("content-type", "").lower()
            if "json" in content_type:
                payload = resp.json()
                if isinstance(payload, dict) and isinstance(payload.get("readings"), list):
                    return payload
                raise ValueError("BMC response JSON did not contain readings")
            html_content = resp.text
    except Exception as e:
        logger.error("Failed to fetch water stock page error_type=%s", type(e).__name__)
        raise RuntimeError("Network error fetching lake data") from e

    try:
        soup = BeautifulSoup(html_content, 'html.parser')
        if "Could not open iView" in soup.get_text(" ", strip=True):
            raise ValueError("BMC report page returned an incompatible SAP iView")
        
        # Look for table rows
        rows = soup.find_all('tr')
        if not rows:
            raise ValueError("No table rows found in the HTML source.")
            
        readings = []
        citywide_percent = None
        
        # Standardize values extraction
        for row in rows:
            cells = [cell.get_text(strip=True) for cell in row.find_all(['td', 'th'])]
            if not cells:
                continue
                
            row_text_lower = " ".join(cells).lower()
            
            matched_lake = None
            for search_key, official_name in LAKE_MAPPINGS.items():
                if search_key in row_text_lower:
                    matched_lake = official_name
                    break
                    
            if matched_lake:
                # Extract all numbers from the cells in this row
                numeric_cells = []
                for cell in cells:
                    clean_cell = cell.replace(',', '').strip()
                    # Match integers or floats
                    match = re.search(r'^[-+]?\d*\.?\d+$', clean_cell)
                    if match:
                        numeric_cells.append(float(clean_cell))
                
                # We expect columns: Live Content (ML), % Stock, 24 hr Rainfall
                # Some tables might have full capacity first: [capacity, content, percent, rain]
                # Some might have just: [content, percent, rain]
                if len(numeric_cells) >= 3:
                    if len(numeric_cells) >= 4:
                        content_ml = numeric_cells[1]
                        percent_stock = numeric_cells[2]
                        rainfall = numeric_cells[3]
                    else:
                        content_ml = numeric_cells[0]
                        percent_stock = numeric_cells[1]
                        rainfall = numeric_cells[2]
                        
                    readings.append({
                        'lake_name': matched_lake,
                        'percent_stock': percent_stock,
                        'content_ml': content_ml,
                        'rainfall_mm_24hr': rainfall
                    })
            
            # Extract combined citywide total percent if available
            if 'total' in row_text_lower or 'combined' in row_text_lower or 'all lakes' in row_text_lower:
                numeric_cells = []
                for cell in cells:
                    clean_cell = cell.replace(',', '').strip()
                    match = re.search(r'^[-+]?\d*\.?\d+$', clean_cell)
                    if match:
                        numeric_cells.append(float(clean_cell))
                # Percentage is usually between 0 and 100
                for num in numeric_cells:
                    if 0.0 <= num <= 100.0 and (citywide_percent is None or num > citywide_percent):
                        citywide_percent = num
        
        if len(readings) < 7:
            raise ValueError(f"Incomplete data: only parsed {len(readings)} of 7 lakes.")
            
        # Try to find a date in the HTML text
        text_content = soup.get_text()
        report_date = None
        date_match = re.search(r'\b(20\d{2}-\d{2}-\d{2})\b', text_content)
        if date_match:
            report_date = date_match.group(1)
        else:
            slash_date_match = re.search(r'\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](20\d{2})\b', text_content)
            if slash_date_match:
                d, m, y = slash_date_match.groups()
                report_date = f"{y}-{int(m):02d}-{int(d):02d}"

        if not report_date:
            raise ValueError("BMC report did not include a recognizable report date")

        # If combined percent is still None, calculate weighted average from the 7 lakes
        if citywide_percent is None:
            lake_capacities = {
                'Upper Vaitarna': 227047.0,
                'Modak Sagar': 128925.0,
                'Tansa': 145080.0,
                'Middle Vaitarna': 193530.0,
                'Bhatsa': 717037.0,
                'Vihar': 27698.0,
                'Tulsi': 8046.0
            }
            total_cap = sum(lake_capacities.values())
            total_content = sum(r['content_ml'] for r in readings)
            citywide_percent = round((total_content / total_cap) * 100, 2)
            
        return {
            'readings': readings,
            'combined_percent_stock': citywide_percent,
            'date': report_date,
            'source_url': source_url
        }
    except Exception as e:
        logger.error("Failed to parse water stock HTML error_type=%s", type(e).__name__)
        raise ValueError("Parsing error in reservoir provider response") from e
