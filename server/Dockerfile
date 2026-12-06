FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/server \
    DATABASE_PATH=/data/urbaninsight.sqlite3 \
    THUMBNAIL_DIR=/data/thumbnails

WORKDIR /app

COPY server/requirements.txt /app/server/requirements.txt
RUN python -m pip install --no-cache-dir --upgrade pip \
    && python -m pip install --no-cache-dir -r /app/server/requirements.txt

COPY server/app /app/server/app
RUN useradd --create-home --uid 10001 urbaninsight \
    && mkdir -p /data/thumbnails \
    && chown -R urbaninsight:urbaninsight /data

USER 10001:10001
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/ready', timeout=3)"

CMD ["uvicorn", "app.main:app", "--app-dir", "/app/server", "--host", "0.0.0.0", "--port", "8000"]
