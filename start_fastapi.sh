#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

ARCH="$(uname -m 2>/dev/null || echo 'unknown')"

if [ ! -d ".venv" ]; then
  echo "[Ánodo] Creando entorno virtual .venv..."
  python3 -m venv .venv
fi

source .venv/bin/activate
echo "[Ánodo] Instalando dependencias de FastAPI..."
pip install --quiet --upgrade pip 2>/dev/null || true
if ! pip install --quiet -r backend/requirements.txt; then
  echo "[Ánodo] Nota: usando dependencias base compatibles con ${ARCH}..."
  pip install --quiet \
    "fastapi>=0.115.0,<1.0.0" \
    "pydantic>=2.7.0,<3.0.0" \
    "uvicorn>=0.30.0,<1.0.0" \
    "websockets>=12.0,<15.0"
fi

if [ ! -f "dist/index.html" ]; then
  case "${ARCH}" in
    x86_64|aarch64)
      if command -v npm >/dev/null 2>&1; then
        echo "[Ánodo] Compilando frontend React PWA..."
        npm run build
      else
        echo "[Ánodo] Aviso: npm no está disponible; copia la carpeta dist/ precompilada para habilitar la interfaz web."
      fi
      ;;
    *)
      echo "[Ánodo] Aviso (${ARCH}): la compilación de Vite/Tailwind v4 requiere 64 bits. Copia la carpeta dist/ precompilada a $(pwd)/dist para habilitar la interfaz web."
      ;;
  esac
fi

PORT="${PORT:-8000}"
HOST="${HOST:-0.0.0.0}"
echo "[Ánodo] Iniciando backend FastAPI + SQLite3 en http://${HOST}:${PORT}"
exec uvicorn backend.main:app --host "${HOST}" --port "${PORT}"
