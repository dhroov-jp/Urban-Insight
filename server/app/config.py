"""
Centralized configuration, loaded from environment variables / .env.

Nothing sensitive is hardcoded here — Sentinel Hub (Copernicus Data Space
Ecosystem) credentials must be supplied via the environment. See
server/.env.example for the full list of variables.
"""
from pathlib import Path
from urllib.parse import urlparse
from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# Load the .env file located at the server package root (server/.env).
# When running the app from the project root (urbaninsight/) the default
# relative env_file could point to the wrong directory, so use an absolute
# path relative to this file to ensure the server reads `server/.env`.
_ENV_PATH = str(Path(__file__).resolve().parent.parent / ".env")


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=_ENV_PATH, env_file_encoding="utf-8", extra="ignore")

    @field_validator("CORS_ORIGINS")
    @classmethod
    def cors_origins_must_be_explicit(cls, origins: list[str]) -> list[str]:
        if not origins or any(origin.strip() == "*" for origin in origins):
            raise ValueError("CORS_ORIGINS must contain explicit origins and cannot include '*'.")
        normalized = [origin.strip().rstrip("/") for origin in origins if origin.strip()]
        if not normalized:
            raise ValueError("CORS_ORIGINS must contain at least one explicit origin.")
        for origin in normalized:
            parsed = urlparse(origin)
            if (
                parsed.scheme not in {"http", "https"}
                or not parsed.netloc
                or parsed.username
                or parsed.password
                or parsed.path
                or parsed.query
                or parsed.fragment
            ):
                raise ValueError("CORS_ORIGINS entries must be exact http(s) origins.")
        return normalized

    @field_validator("TRUSTED_PROXY_IPS")
    @classmethod
    def trusted_proxy_entries_are_valid(cls, addresses: list[str]) -> list[str]:
        from ipaddress import ip_network

        for address in addresses:
            ip_network(address, strict=False)
        return addresses

    @model_validator(mode="after")
    def production_security_is_configured(self):
        if self.APP_ENV.lower() not in {"development", "production"}:
            raise ValueError("APP_ENV must be 'development' or 'production'.")
        if self.APP_ENV.lower() == "production":
            if "DATABASE_PATH" not in self.model_fields_set:
                raise ValueError("Production requires DATABASE_PATH on persistent storage.")
            if "THUMBNAIL_DIR" not in self.model_fields_set:
                raise ValueError("Production requires THUMBNAIL_DIR on persistent storage.")
            if not Path(self.DATABASE_PATH).is_absolute() or not Path(self.THUMBNAIL_DIR).is_absolute():
                raise ValueError("Production database and thumbnail paths must be absolute persistent paths.")
            if "MEDIA_DIR" in self.model_fields_set:
                if not Path(self.MEDIA_DIR).is_absolute():
                    raise ValueError("Production media directory path must be an absolute persistent path.")
            else:
                self.MEDIA_DIR = str(Path(self.DATABASE_PATH).parent / "urbanpulse_media")
            if any(
                not origin.startswith("https://")
                or "localhost" in origin
                or "127.0.0.1" in origin
                for origin in self.CORS_ORIGINS
            ):
                raise ValueError("Production CORS_ORIGINS must contain only exact HTTPS frontend origins.")
        return self

    # --- Copernicus Data Space Ecosystem / Sentinel Hub OAuth ---
    # Create a free account at https://dataspace.copernicus.eu and register
    # an OAuth client under "User Settings" -> "OAuth clients".
    SH_CLIENT_ID: str = ""
    SH_CLIENT_SECRET: str = ""

    # CDSE endpoints (stable as of 2026; override if Copernicus changes them)
    SH_TOKEN_URL: str = (
        "https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token"
    )
    SH_CATALOG_URL: str = "https://sh.dataspace.copernicus.eu/api/v1/catalog/1.0.0/search"
    SH_PROCESS_URL: str = "https://sh.dataspace.copernicus.eu/api/v1/process"

    # --- Scene search defaults (overridable per-request) ---
    DEFAULT_LOOKBACK_DAYS: int = 60          # window to search for the "after" scene
    DEFAULT_BASELINE_OFFSET_DAYS: int = 180  # how far back to look for the "before" scene
    DEFAULT_BASELINE_WINDOW_DAYS: int = 45   # search window around the baseline offset
    DEFAULT_MAX_CLOUD_COVER: float = 20.0    # percent

    # --- Change detection thresholds ---
    NDBI_CHANGE_THRESHOLD: float = 0.15      # min NDBI increase to flag as "new built-up"
    NDVI_DROP_CORROBORATION: float = 0.10    # NDVI decrease that corroborates construction
    MIN_POLYGON_AREA_M2: float = 200.0       # drop tiny/noisy polygons after vectorization

    # --- Imagery request sizing ---
    MAX_AOI_AREA_KM2: float = 400.0          # safety cap so requests stay cheap/fast
    PROCESSING_RESOLUTION_M: float = 10.0    # Sentinel-2 native resolution for B08/B04; B11 is resampled
    THUMBNAIL_MAX_PX: int = 512

    # --- Cache / storage ---
    DATABASE_PATH: str = str(Path(__file__).resolve().parent.parent / "data" / "cache.db")
    THUMBNAIL_DIR: str = str(Path(__file__).resolve().parent.parent / "data" / "thumbnails")
    MEDIA_DIR: str = str(Path(__file__).resolve().parent.parent / "data" / "urbanpulse_media")
    DATABASE_BUSY_TIMEOUT_MS: int = Field(default=5000, ge=100, le=60000)
    CACHE_TTL_HOURS: int = 24  # re-check the same AOI+date-pair after this long, in case of reprocessing

    # --- CORS ---
    APP_ENV: str = "development"
    LOG_LEVEL: str = "INFO"
    ENABLE_SCHEDULER: bool = True
    CORS_ORIGINS: list[str] = ["http://localhost:3000", "http://127.0.0.1:3000"]
    TRUSTED_PROXY_IPS: list[str] = []
    RATE_LIMIT_CONSTRUCTION_PER_MINUTE: int = Field(default=5, ge=1)
    RATE_LIMIT_TRAVEL_PER_MINUTE: int = Field(default=8, ge=1)
    RATE_LIMIT_PROVIDER_PER_MINUTE: int = Field(default=180, ge=1)
    RATE_LIMIT_COMMUNITY_REPORTS_PER_HOUR: int = Field(default=5, ge=1)
    RATE_LIMIT_COMMUNITY_VOTES_PER_MINUTE: int = Field(default=30, ge=1)
    RATE_LIMIT_COMMUNITY_REPLIES_PER_HOUR: int = Field(default=10, ge=1)
    RATE_LIMIT_RESERVOIR_MANUAL_PER_MINUTE: int = Field(default=1, ge=1)
    RATE_LIMIT_SAVED_LOCATIONS_PER_MINUTE: int = Field(default=30, ge=1)
    RATE_LIMIT_ALERT_EVALUATIONS_PER_HOUR: int = Field(default=4, ge=1)
    RATE_LIMIT_REPORTS_PER_HOUR: int = Field(default=5, ge=1)
    RATE_LIMIT_ANONYMOUS_SESSIONS_PER_MINUTE: int = Field(default=60, ge=1)
    ANONYMOUS_SESSION_TTL_HOURS: int = Field(default=24, ge=1, le=720)
    URBANPULSE_MAX_PHOTO_BYTES: int = Field(default=8 * 1024 * 1024, ge=1024, le=8 * 1024 * 1024)
    REPORT_MAX_AREAS: int = Field(default=5, ge=1, le=5)
    REPORT_MAX_COMMUNITY_ITEMS: int = Field(default=100, ge=1, le=100)
    ALERT_EVALUATION_INTERVAL_MINUTES: int = Field(default=15, ge=5)
    ALERT_EVALUATION_MAX_LOCATIONS_PER_RUN: int = Field(default=20, ge=1, le=100)
    ALERT_TRAFFIC_COOLDOWN_MINUTES: int = Field(default=60, ge=1)
    ALERT_AQI_COOLDOWN_MINUTES: int = Field(default=120, ge=1)
    URBANPULSE_SIGNING_SECRET: str = ""

    # --- Reservoirs ---
    RESERVOIR_SCRAPER_URL: str = (
        "https://portal.mcgm.gov.in/irj/portal/anonymous/qlhydrlc?guest_user=english"
    )
    RESERVOIR_FALLBACK_URL: str = "https://www.mumbailakewaterlevel.in/"
    RESERVOIR_DEMAND_ML_DAY: float = 4200.0
    RESERVOIR_REFRESH_INTERVAL_SECONDS: int = 21600
    RESERVOIR_MANUAL_REFRESH_COOLDOWN_SECONDS: int = 60

    # --- Live External API Keys ---
    TOMTOM_API_KEY: str = ""
    WAQI_API_KEY: str = ""
    GOOGLE_MAPS_API_KEY: str = ""
    TRAVEL_CACHE_TTL_SECONDS: int = 300
    MAX_ROUTE_REQUESTS_PER_SEARCH: int = 25
    TRAVEL_DATA_MODE: str = "live"
    
    # --- NASA Earthdata Credentials ---
    EARTHDATA_USERNAME: str = ""
    EARTHDATA_PASSWORD: str = ""
    BLACKMARBLE_TOKEN: str = ""

    @field_validator("LOG_LEVEL")
    @classmethod
    def log_level_is_supported(cls, value: str) -> str:
        normalized = value.upper()
        if normalized not in {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}:
            raise ValueError("LOG_LEVEL must be DEBUG, INFO, WARNING, ERROR, or CRITICAL.")
        return normalized


settings = Settings()
