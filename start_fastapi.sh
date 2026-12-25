#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -d ".venv" ]; then
  echo "[Ánodo] Creando entorno virtual .venv..."
  python3 -m venv .venv
fi

source .venv/bin/activate
echo "[Ánodo] Instalando dependencias de FastAPI..."
pip install --quiet --upgrade pip
pip install --quiet -r backend/requirements.txt

if [ ! -d "dist" ]; then
  echo "[Ánodo] Compilando frontend React PWA..."
  npm run build
fi

PORT="${PORT:-8000}"
HOST="${HOST:-0.0.0.0}"
echo "[Ánodo] Iniciando backend FastAPI + SQLite3 en http://${HOST}:${PORT}"
exec uvicorn backend.main:app --host "${HOST}" --port "${PORT}"
