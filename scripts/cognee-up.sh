#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/.taktfab/cognee-data/system" "$ROOT/.taktfab/cognee-data/storage"

export NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1,localhost"
export no_proxy="${no_proxy:+$no_proxy,}127.0.0.1,localhost"
unset HTTP_PROXY http_proxy HTTPS_PROXY https_proxy

export ENABLE_BACKEND_ACCESS_CONTROL=false
export REQUIRE_AUTHENTICATION=false
export TELEMETRY_DISABLED=1
export SYSTEM_ROOT_DIRECTORY="$ROOT/.taktfab/cognee-data/system"
export DATA_ROOT_DIRECTORY="$ROOT/.taktfab/cognee-data/storage"

# 100% local Ollama embeddings + knowledge-graph extraction ($0.00 API spend)
export LLM_PROVIDER="${LLM_PROVIDER:-ollama}"
export LLM_MODEL="${LLM_MODEL:-gemma4:26b}"
export LLM_ENDPOINT="${LLM_ENDPOINT:-http://127.0.0.1:11434}"
export LLM_API_KEY="${LLM_API_KEY:-ollama}"
export EMBEDDING_PROVIDER="${EMBEDDING_PROVIDER:-ollama}"
export EMBEDDING_MODEL="${EMBEDDING_MODEL:-nomic-embed-text:latest}"
export EMBEDDING_ENDPOINT="${EMBEDDING_ENDPOINT:-http://127.0.0.1:11434/api/embed}"
export EMBEDDING_DIMENSIONS="${EMBEDDING_DIMENSIONS:-768}"
# Omit HUGGINGFACE_TOKENIZER so Cognee uses offline tiktoken (zero HuggingFace downloads)

exec "$ROOT/.taktfab/cognee-venv/bin/uvicorn" cognee.api.client:app --host 127.0.0.1 --port "${COGNEE_PORT:-8020}"
