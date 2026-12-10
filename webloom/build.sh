#!/bin/sh
# Build webloom's static site into dist/: the page, its modules and the vendored code,
# with vendor/xbloom-ble (a symlink to ../js/src in this repo) copied in as real files.
#   ./build.sh            → dist/
#   ./build.sh deploy     → bump the patch version (committed), dist/, then publish to
#                           Cloudflare Pages project "bloomonweb"
# The version (package.json) is stamped into dist/settings.html, shown faintly there.
set -e
cd "$(dirname "$0")"
if [ "$1" = deploy ]; then
  npm version patch --no-git-tag-version >/dev/null
  git commit -q -m "chore(webloom): v$(node -p 'require("./package.json").version')" \
    -- package.json package-lock.json
fi
VERSION=$(node -p 'require("./package.json").version')
rm -rf dist
mkdir dist
cp -RL index.html settings.html src vendor dist/
find dist -name '*.test.js' -delete
sed -i.bak "s/name=\"webloom-version\" content=\"\"/name=\"webloom-version\" content=\"$VERSION\"/" \
  dist/settings.html && rm dist/settings.html.bak
if [ "$1" = deploy ]; then
  npx wrangler pages deploy dist --project-name bloomonweb --branch main --commit-dirty=true
fi
