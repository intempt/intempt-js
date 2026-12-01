#!/usr/bin/env bash
# Publishes dist/intempt.min.js to the CDN bucket and writes a sha256 manifest next to it.
#
# Usage: scripts/publish-cdn.sh <bucket> <include-root: true|false>
#
# Keys written:
#   v1/intempt.min.js                  always (the path every customer snippet loads)
#   intempt.min.js                     only when include-root is true (legacy root path)
#   v1/intempt.min.js.manifest.json    sha256, size, S3 version ids, commit and run of this deploy
#
# In production the bucket policy denies writes to these keys for every principal except
# GithubActionsIntemptJSDeployer (infra: layers/edge/cdn.intempt.com/sdk-lockdown.tf), and every
# write emails audit-tamper-alarms. The manifest is the reference to check the live bundle against:
#   curl -s https://cdn.intempt.com/v1/intempt.min.js | sha256sum
#   curl -s https://cdn.intempt.com/v1/intempt.min.js.manifest.json
#
# Each object is uploaded with its SHA-256 checksum, so S3 rejects a body that does not match,
# and the stored checksum is read back and compared before the manifest is written.
set -euo pipefail

bucket="${1:?bucket}"
include_root="${2:-false}"
file="dist/intempt.min.js"

test -s "$file" || { echo "$file is missing or empty" >&2; exit 1; }

sha256_hex="$(sha256sum "$file" | cut -d' ' -f1)"
sha256_b64="$(node -e 'process.stdout.write(Buffer.from(process.argv[1], "hex").toString("base64"))' "$sha256_hex")"
size="$(stat -c %s "$file")"

keys=("v1/intempt.min.js")
if [ "$include_root" = "true" ]; then
  keys+=("intempt.min.js")
fi

entries=()
for key in "${keys[@]}"; do
  version="$(aws s3api put-object \
    --bucket "$bucket" \
    --key "$key" \
    --body "$file" \
    --content-type application/javascript \
    --checksum-algorithm SHA256 \
    --checksum-sha256 "$sha256_b64" \
    --query VersionId --output text)"

  stored="$(aws s3api head-object \
    --bucket "$bucket" \
    --key "$key" \
    --checksum-mode ENABLED \
    --query ChecksumSHA256 --output text)"
  if [ "$stored" != "$sha256_b64" ]; then
    echo "s3://$bucket/$key version $version has checksum $stored, expected $sha256_b64" >&2
    exit 1
  fi

  echo "s3://$bucket/$key version $version sha256 $sha256_hex"
  entries+=("$key=$version")
done

manifest="$(mktemp)"
SHA256="$sha256_hex" SIZE="$size" PUBLISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" node -e '
  const env = process.env;
  const objects = process.argv.slice(1).map((e) => {
    const i = e.indexOf("=");
    return { key: e.slice(0, i), versionId: e.slice(i + 1) };
  });
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  const repo = env.GITHUB_REPOSITORY || "intempt/intempt-js";
  console.log(JSON.stringify({
    file: "intempt.min.js",
    sha256: env.SHA256,
    size: Number(env.SIZE),
    objects,
    commit: env.GITHUB_SHA || "unknown",
    ref: env.GITHUB_REF || "unknown",
    run: `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID || 0}`,
    publishedAt: env.PUBLISHED_AT,
  }, null, 2));
' "${entries[@]}" > "$manifest"

aws s3api put-object \
  --bucket "$bucket" \
  --key "v1/intempt.min.js.manifest.json" \
  --body "$manifest" \
  --content-type application/json \
  --cache-control "no-cache" \
  --checksum-algorithm SHA256 >/dev/null

mkdir -p dist-manifest
cp "$manifest" dist-manifest/intempt.min.js.manifest.json

{
  echo "### CDN publish"
  echo
  echo "sha256 \`$sha256_hex\` ($size bytes)"
  echo
  echo '```json'
  cat "$manifest"
  echo '```'
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
