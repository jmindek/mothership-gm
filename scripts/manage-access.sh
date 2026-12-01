#!/usr/bin/env bash
set -euo pipefail

# Manage SHA-256 hashed Basic Auth credentials in the CloudFront KeyValueStore
# without storing secrets in git, CloudFormation, or shell history.
#
# Usage:
#   AWS_PROFILE=jerry-builder ./scripts/manage-access.sh owner        # Set/rotate personal login
#   AWS_PROFILE=jerry-builder ./scripts/manage-access.sh demo         # Enable temporary guest demo login
#   AWS_PROFILE=jerry-builder ./scripts/manage-access.sh revoke-demo  # Immediately revoke guest demo login
#   AWS_PROFILE=jerry-builder ./scripts/manage-access.sh status       # Show active login keys (no secrets)

STACK_NAME="${STACK_NAME:-mothership-gm}"
REGION_ARGS=()
if [[ -n "${AWS_REGION:-}" ]]; then
  REGION_ARGS=(--region "$AWS_REGION")
fi

usage() {
  echo "Usage: [AWS_PROFILE=jerry-builder] [STACK_NAME=mothership-gm] $0 {owner|demo|revoke-demo|status}" >&2
  exit 1
}

[[ $# -eq 1 ]] || usage
ACTION="$1"

KVS_ARN="$(aws cloudformation describe-stacks \
  ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} \
  --stack-name "$STACK_NAME" \
  --query "Stacks[0].Outputs[?OutputKey=='AuthKeyValueStoreArn'].OutputValue" \
  --output text)"

if [[ -z "$KVS_ARN" || "$KVS_ARN" == "None" ]]; then
  echo "Error: Could not find AuthKeyValueStoreArn output on stack '${STACK_NAME}'." >&2
  exit 1
fi

get_etag() {
  aws cloudfront-keyvaluestore describe-key-value-store \
    --kvs-arn "$KVS_ARN" \
    --query "ETag" \
    --output text
}

sha256_hex() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  else
    openssl dgst -sha256 | awk '{print $NF}'
  fi
}

generate_password() {
  # 24 URL-safe random characters (~144 bits of entropy)
  openssl rand -base64 32 | tr -dc 'A-Za-z0-9' | head -c 24
}

set_credential() {
  local key_name="$1"
  local label="$2"
  local username password generated=false header digest etag

  read -r -p "${label} username: " username
  if [[ -z "$username" || "$username" == *:* ]]; then
    echo "Error: username cannot be empty or contain ':'." >&2
    exit 1
  fi

  read -r -s -p "${label} password (press Enter to auto-generate 24-char strong password): " password
  echo
  if [[ -z "$password" ]]; then
    password="$(generate_password)"
    generated=true
  elif [[ ${#password} -lt 16 ]]; then
    echo "Error: password must be at least 16 characters (or press Enter to auto-generate)." >&2
    exit 1
  fi

  header="Basic $(printf '%s:%s' "$username" "$password" | base64 | tr -d '\r\n')"
  digest="$(printf '%s' "$header" | sha256_hex)"
  etag="$(get_etag)"

  aws cloudfront-keyvaluestore put-key \
    --kvs-arn "$KVS_ARN" \
    --if-match "$etag" \
    --key "$key_name" \
    --value "$digest" >/dev/null

  echo "Updated '${key_name}' (SHA-256 digest stored in CloudFront KeyValueStore; takes effect globally within seconds)."
  if [[ "$generated" == "true" ]]; then
    echo "Generated password (save this now; it is not stored in plaintext anywhere):"
    echo "  ${password}"
  fi
}

case "$ACTION" in
  owner)
    set_credential "owner_auth_sha256" "Owner"
    ;;
  demo)
    set_credential "demo_auth_sha256" "Guest demo"
    ;;
  revoke-demo)
    etag="$(get_etag)"
    if aws cloudfront-keyvaluestore delete-key \
      --kvs-arn "$KVS_ARN" \
      --if-match "$etag" \
      --key "demo_auth_sha256" >/dev/null 2>&1; then
      echo "Revoked 'demo_auth_sha256'. Guest access is now disabled."
    else
      echo "No active 'demo_auth_sha256' credential found (already disabled)."
    fi
    ;;
  status)
    echo "Active credential keys in ${STACK_NAME} KeyValueStore:"
    aws cloudfront-keyvaluestore list-keys \
      --kvs-arn "$KVS_ARN" \
      --query "Items[].Key" \
      --output table
    ;;
  *)
    usage
    ;;
esac
