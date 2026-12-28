FROM python:3.12-slim-bookworm

WORKDIR /app

COPY backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY backend/ .

RUN groupadd -g 1000 quickscope && useradd -u 1000 -g quickscope -m -s /bin/bash quickscope \
    && mkdir -p /data && chown -R quickscope:quickscope /data /app

ENV QUICKSCOPE_DATA_DIR=/data
ENV QUICKSCOPE_PARSER=libxrk

USER quickscope

EXPOSE 8000

CMD ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
