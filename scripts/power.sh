#!/usr/bin/env bash
set -euo pipefail

# Shut down (disable) or wake up (enable) the Mothership GM CloudFront endpoint
# between demos. Keeps URL, KVS auth hashes, and SSM OpenRouter config intact.
#
# Usage:
#   AWS_PROFILE=jerry-builder ./scripts/power.sh off     # Shut down CloudFront edge
#   AWS_PROFILE=jerry-builder ./scripts/power.sh on      # Wake up CloudFront edge
#   AWS_PROFILE=jerry-builder ./scripts/power.sh status  # Show current power & deploy state

STACK_NAME="${STACK_NAME:-mothership-gm}"
REGION_ARGS=()
if [[ -n "${AWS_REGION:-}" ]]; then
  REGION_ARGS=(--region "$AWS_REGION")
fi

usage() {
  echo "Usage: [AWS_PROFILE=jerry-builder] [DISTRIBUTION_ID=...] $0 {on|off|status}" >&2
  exit 1
}

[[ $# -eq 1 ]] || usage
ACTION="$1"

DIST_ID="${DISTRIBUTION_ID:-}"
if [[ -z "$DIST_ID" ]]; then
  DIST_ID="$(aws cloudformation describe-stacks \
    ${REGION_ARGS[@]+"${REGION_ARGS[@]}"} \
    --stack-name "$STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='DistributionId'].OutputValue" \
    --output text)"
fi

if [[ -z "$DIST_ID" || "$DIST_ID" == "None" ]]; then
  echo "Error: Could not resolve DistributionId from DISTRIBUTION_ID or stack '${STACK_NAME}'." >&2
  exit 1
fi

print_status() {
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    # Omit CloudFront hostname and distribution ID from public GitHub Actions logs
    aws cloudfront get-distribution \
      --id "$DIST_ID" \
      --query '{Enabled: Distribution.DistributionConfig.Enabled, Status: Distribution.Status}' \
      --output table
  else
    aws cloudfront get-distribution \
      --id "$DIST_ID" \
      --query '{DistributionId: Distribution.Id, Url: join(``, [`https://`, Distribution.DomainName]), Enabled: Distribution.DistributionConfig.Enabled, Status: Distribution.Status}' \
      --output table
  fi
}

set_enabled() {
  local target_bool="$1"
  local tmp_resp tmp_cfg etag current
  tmp_resp="$(mktemp)"
  tmp_cfg="$(mktemp)"
  trap 'rm -f "$tmp_resp" "$tmp_cfg"' RETURN

  aws cloudfront get-distribution-config --id "$DIST_ID" --output json > "$tmp_resp"

  current="$(python3 -c '
import json, sys
data = json.load(open(sys.argv[1]))
print("true" if data["DistributionConfig"]["Enabled"] else "false")
' "$tmp_resp")"

  if [[ "$current" == "$target_bool" ]]; then
    echo "CloudFront distribution ${DIST_ID} is already Enabled=${target_bool}."
    print_status
    return 0
  fi

  etag="$(python3 -c '
import json, sys
data = json.load(open(sys.argv[1]))
target = sys.argv[2] == "true"
cfg = data["DistributionConfig"]
cfg["Enabled"] = target
with open(sys.argv[3], "w") as f:
    json.dump(cfg, f)
print(data["ETag"])
' "$tmp_resp" "$target_bool" "$tmp_cfg")"

  aws cloudfront update-distribution \
    --id "$DIST_ID" \
    --if-match "$etag" \
    --distribution-config "file://${tmp_cfg}" >/dev/null

  echo "Updated distribution ${DIST_ID} to Enabled=${target_bool}. Waiting for CloudFront propagation (~2-3 min)..."
  aws cloudfront wait distribution-deployed --id "$DIST_ID"
  echo "Done."
  print_status
}

case "$ACTION" in
  status)
    print_status
    ;;
  on)
    set_enabled "true"
    ;;
  off)
    set_enabled "false"
    ;;
  *)
    usage
    ;;
esac
