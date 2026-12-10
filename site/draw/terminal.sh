#!/usr/bin/env bash
# Opens the Ghostty window for the recording: 95 columns at 16pt, the drawing canvas's 960pt width, centred across the
# bottom half of the main screen, in this folder with DATABASE_URL set, so the take types only `cat watch.ts` and
# `node watch.ts`. It is a separate Ghostty instance that quits when its window closes; other Ghostty windows keep
# their own settings.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
# Measured from Ghostty 1.4 windows at 16pt with 10% more line height on a 2x screen: each column is 9.5pt and each
# row 23pt, and the padding and title bar add 58pt across and 88pt down. 95 columns make 960pt, the canvas's width.
COLS=95 CELL_W=9.5 CELL_H=23 EXTRA_W=58 EXTRA_H=88 GAP=8
read -r SCREEN_W SCREEN_H < <(osascript -l JavaScript -e 'ObjC.import("AppKit"); const v = $.NSScreen.mainScreen.visibleFrame; `${v.size.width} ${v.size.height}`')
read -r X Y ROWS < <(awk -v w="$SCREEN_W" -v h="$SCREEN_H" -v c=$COLS -v cw=$CELL_W -v ch=$CELL_H -v ew=$EXTRA_W -v eh=$EXTRA_H -v g=$GAP 'BEGIN {
  printf "%d %d %d\n", (w - (c * cw + ew)) / 2, h / 2 + g, (h / 2 - 2 * g - eh) / ch }')
open -na Ghostty.app --args \
  --font-size=16 --adjust-cell-height=10% --window-padding-x=14 --window-padding-y=10 --window-padding-balance=true \
  --window-width=$COLS --window-height="$ROWS" --window-position-x="$X" --window-position-y="$Y" \
  --background-opacity=1 --window-save-state=never --quit-after-last-window-closed=true \
  --working-directory="$DIR" --env="DATABASE_URL=postgres://postgres@127.0.0.1:57431/postgres"
echo "Ghostty: $COLS x $ROWS at ($X, $Y) on a ${SCREEN_W} x ${SCREEN_H} screen."
