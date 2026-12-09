FROM python:3.13-slim
WORKDIR /app
COPY pyproject.toml ./
COPY quickscope_server ./quickscope_server
RUN pip install --no-cache-dir .
EXPOSE 8000
# Proxy headers are trusted so a TLS proxy on this host (e.g. `tailscale serve`) gets https links.
# The server uses them only to build the caller's own download link.
CMD ["uvicorn", "--factory", "quickscope_server.main:create", "--host", "0.0.0.0", "--port", "8000", \
     "--proxy-headers", "--forwarded-allow-ips", "*"]
