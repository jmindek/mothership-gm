#!/usr/bin/env bash
set -euo pipefail

# Configure server-side cloud LLM routing in AWS SSM Parameter Store (Standard
# tier = $0/month) so your LLM API key never touches the browser or git.
#
# Usage:
#   AWS_PROFILE=jerry-builder ./scripts/manage-llm.sh set      # Set upstream URL, model, and API key
#   AWS_PROFILE=jerry-builder ./scripts/manage-llm.sh set-key  # Set/rotate only the encrypted API key
#   AWS_PROFILE=jerry-builder ./scripts/manage-llm.sh status   # Show configured URL/model (never prints key)
#   AWS_PROFILE=jerry-builder ./scripts/manage-llm.sh clear    # Remove LLM proxy parameters

STACK_NAME="${STACK_NAME:-mothership-gm}"
PREFIX="/${STACK_NAME}/llm"
REGION_ARGS=()
if [[ -n "${AWS_REGION:-}" ]]; then
  REGION_ARGS=(--region "$AWS_REGION")
fi

usage() {
  echo "Usage: [AWS_PROFILE=jerry-builder] [STACK_NAME=mothership-gm] $0 {set|set-key|status|clear}" >&2
  exit 1
}

[[ $# -eq 1 ]] || usage
ACTION="$1"

case "$ACTION" in
  set)
    echo "Configuring SSM parameters under ${PREFIX} (Standard tier, \$0/mo)."
    echo "Examples:"
    echo "  OpenRouter: https://openrouter.ai/api/v1"
    echo "  OpenAI:     https://api.openai.com/v1"
    read -r -p "Upstream HTTPS Base URL: " base_url
    if [[ "$base_url" != https://* ]]; then
      echo "Error: Base URL must start with https://" >&2
      exit 1
    fi

    read -r -p "Default model ID (e.g. anthropic/claude-3.5-sonnet or gpt-4o-mini): " model_id
    if [[ -z "$model_id" ]]; then
      echo "Error: model ID cannot be empty." >&2
      exit 1
    fi

    read -r -p "Optional embedding model ID for Mission RAG (e.g. openai/text-embedding-3-small, Enter to skip): " embed_model_id

    read -r -s -p "Upstream API key (stored encrypted as SSM SecureString): " api_key
    echo
    if [[ -z "$api_key" ]]; then
      echo "Error: API key cannot be empty." >&2
      exit 1
    fi

    aws ssm put-parameter ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} \
      --name "${PREFIX}/base-url" \
      --type String \
      --value "$base_url" \
      --overwrite >/dev/null

    aws ssm put-parameter ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} \
      --name "${PREFIX}/model" \
      --type String \
      --value "$model_id" \
      --overwrite >/dev/null

    if [[ -n "$embed_model_id" ]]; then
      aws ssm put-parameter ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} \
        --name "${PREFIX}/embedding-model" \
        --type String \
        --value "$embed_model_id" \
        --overwrite >/dev/null
    fi

    aws ssm put-parameter ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} \
      --name "${PREFIX}/api-key" \
      --type SecureString \
      --value "$api_key" \
      --overwrite >/dev/null

    echo "Updated ${PREFIX}/{base-url,model,api-key}${embed_model_id:+,embedding-model}."
    echo "Changes take effect within 60 seconds (Lambda config cache TTL)."
    ;;
  set-key)
    if [[ -n "${OPENROUTER_API_KEY:-}" ]]; then
      read -r -s -p "Upstream API key (press Enter to use \$OPENROUTER_API_KEY from your shell): " api_key
      echo
      api_key="${api_key:-$OPENROUTER_API_KEY}"
    else
      read -r -s -p "Upstream API key (stored encrypted as SSM SecureString): " api_key
      echo
    fi
    if [[ -z "$api_key" ]]; then
      echo "Error: API key cannot be empty." >&2
      exit 1
    fi

    aws ssm put-parameter ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} \
      --name "${PREFIX}/api-key" \
      --type SecureString \
      --value "$api_key" \
      --overwrite >/dev/null

    echo "Updated ${PREFIX}/api-key (SecureString). Takes effect within 60 seconds."
    ;;
  status)
    base_url="$(aws ssm get-parameter ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} --name "${PREFIX}/base-url" --query 'Parameter.Value' --output text 2>/dev/null || echo '(not set)')"
    model_id="$(aws ssm get-parameter ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} --name "${PREFIX}/model" --query 'Parameter.Value' --output text 2>/dev/null || echo '(not set)')"
    embed_model_id="$(aws ssm get-parameter ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} --name "${PREFIX}/embedding-model" --query 'Parameter.Value' --output text 2>/dev/null || echo '(not set)')"
    if aws ssm get-parameter ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} --name "${PREFIX}/api-key" --query 'Parameter.Type' --output text >/dev/null 2>&1; then
      key_status="set (SecureString, hidden)"
    else
      key_status="(not set)"
    fi
    echo "SSM Prefix: ${PREFIX}"
    echo "  base-url:        ${base_url}"
    echo "  model:           ${model_id}"
    echo "  embedding-model: ${embed_model_id}"
    echo "  api-key:         ${key_status}"
    ;;
  clear)
    aws ssm delete-parameters ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} \
      --names "${PREFIX}/base-url" "${PREFIX}/model" "${PREFIX}/embedding-model" "${PREFIX}/api-key" >/dev/null
    echo "Cleared ${PREFIX}/{base-url,model,embedding-model,api-key}. Proxy will return 503 until reconfigured."
    ;;
  *)
    usage
    ;;
esac
