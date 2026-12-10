#!/bin/sh
# Build webloom's static site into dist/: the page, its modules and the vendored code,
# with vendor/xbloom-ble (a symlink to ../js/src in this repo) copied in as real files.
#   ./build.sh            → dist/
#   ./build.sh deploy     → dist/, then publish to Cloudflare Pages project "bloomonweb"
set -e
cd "$(dirname "$0")"
rm -rf dist
mkdir dist
cp -RL index.html settings.html src vendor dist/
find dist -name '*.test.js' -delete
if [ "$1" = deploy ]; then
  npx wrangler pages deploy dist --project-name bloomonweb --branch main --commit-dirty=true
fi
