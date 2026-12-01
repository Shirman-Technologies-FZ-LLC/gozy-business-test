#!/usr/bin/env bash
# gozy website · deploy to S3 + CloudFront
# Usage: ./deploy.sh <bucket-name> <cloudfront-distribution-id>
# Needs the AWS CLI signed in (same credentials you use for the API).
set -euo pipefail
BUCKET="${1:?bucket name}"; DIST="${2:?cloudfront distribution id}"
cd "$(dirname "$0")"
aws s3 sync . "s3://$BUCKET" --delete --exclude ".DS_Store" --exclude "deploy.sh" --exclude "README.md" --exclude "*.md" \
  --cache-control "public, max-age=300"
aws s3 cp "s3://$BUCKET/config.js" "s3://$BUCKET/config.js" --metadata-directive REPLACE --cache-control "no-cache" --content-type "application/javascript"
aws cloudfront create-invalidation --distribution-id "$DIST" --paths "/*" >/dev/null
echo "Deployed to $BUCKET and invalidated $DIST"
