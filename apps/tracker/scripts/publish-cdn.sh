#!/usr/bin/env bash
# Publishes dist/intempt-launcher.js (default) or dist/intempt-js-choose.js to the CDN bucket as
# v1/<file> and writes a sha256 manifest next to it (v1/<file>.manifest.json: tracker version, commit, run).
#
# Usage: scripts/publish-cdn.sh <bucket> [launcher|choose]
#   (run from apps/tracker, after `BUILD_TARGET=launcher pnpm exec vite build --mode production --minify`;
#    the choose file after `BUILD_TARGET=choose ...`. Publish choose BEFORE launcher: the launcher loads it.)
#
# The bucket policy denies writes to v1/* for every principal except
# GithubActionsIntemptJSDeployer (infra: layers/edge/cdn.intempt.com/sdk-lockdown.tf), and every
# write emails audit-tamper-alarms. Check the live file against the manifest:
#   curl -s https://cdn.intempt.com/v1/intempt-js-launcher.js | sha256sum
#   curl -s https://cdn.intempt.com/v1/intempt-js-launcher.js.manifest.json
#   (choose: replace intempt-js-launcher.js with intempt-js-choose.js)
#
# The object is uploaded with its SHA-256 checksum, so S3 rejects a body that does not match,
# and the stored checksum is read back and compared before the manifest is written.
set -euo pipefail

bucket="${1:?bucket}"
case "${2:-launcher}" in
  launcher) name="intempt-js-launcher.js"; file="dist/intempt-launcher.js" ;;
  choose) name="intempt-js-choose.js"; file="dist/intempt-js-choose.js" ;;
  *) echo "unknown file: ${2}" >&2; exit 1 ;;
esac
key="v1/$name"

test -s "$file" || { echo "$file is missing or empty" >&2; exit 1; }

sha256_hex="$(sha256sum "$file" | cut -d' ' -f1)"
sha256_b64="$(node -e 'process.stdout.write(Buffer.from(process.argv[1], "hex").toString("base64"))' "$sha256_hex")"
size="$(stat -c %s "$file")"
tracker_version="$(node -p 'require("./package.json").version')"

version="$(aws s3api put-object \
  --bucket "$bucket" \
  --key "$key" \
  --body "$file" \
  --content-type application/javascript \
  --cache-control "public, max-age=60" \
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

manifest="$(mktemp)"
SHA256="$sha256_hex" SIZE="$size" VERSION_ID="$version" KEY="$key" FILE_NAME="$name" TRACKER_VERSION="$tracker_version" \
PUBLISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" node -e '
  const env = process.env;
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  const repo = env.GITHUB_REPOSITORY || "intempt/intempt-js";
  console.log(JSON.stringify({
    file: env.FILE_NAME,
    sha256: env.SHA256,
    size: Number(env.SIZE),
    trackerVersion: env.TRACKER_VERSION,
    objects: [{ key: env.KEY, versionId: env.VERSION_ID }],
    commit: env.GITHUB_SHA || "unknown",
    ref: env.GITHUB_REF || "unknown",
    run: `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID || 0}`,
    publishedAt: env.PUBLISHED_AT,
  }, null, 2));
' > "$manifest"

aws s3api put-object \
  --bucket "$bucket" \
  --key "$key.manifest.json" \
  --body "$manifest" \
  --content-type application/json \
  --cache-control "no-cache" \
  --checksum-algorithm SHA256 >/dev/null

mkdir -p dist-manifest
cp "$manifest" "dist-manifest/$name.manifest.json"

{
  echo "### $name CDN publish"
  echo
  echo "sha256 \`$sha256_hex\` ($size bytes), tracker $tracker_version"
  echo
  echo '```json'
  cat "$manifest"
  echo '```'
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
