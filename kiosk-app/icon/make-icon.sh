#!/bin/bash
# icon.html を Chrome で撮り、AppIcon.icns を作る。絵を変えたときだけ実行すればよい。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
SET="$TMP/AppIcon.iconset"
mkdir "$SET"
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --default-background-color=00000000 \
  --user-data-dir="$TMP/chrome" --window-size=1024,1024 --virtual-time-budget=4000 \
  --screenshot="$TMP/icon.png" "file://$HERE/icon.html" >/dev/null 2>&1
for s in 16 32 128 256 512; do
  sips -z "$s" "$s" "$TMP/icon.png" --out "$SET/icon_${s}x${s}.png" >/dev/null
  sips -z "$((s * 2))" "$((s * 2))" "$TMP/icon.png" --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$SET" -o "$HERE/AppIcon.icns"
echo "$HERE/AppIcon.icns"
