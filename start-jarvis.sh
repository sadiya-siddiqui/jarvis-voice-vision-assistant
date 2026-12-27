#!/usr/bin/env bash
set -u

# Resolve the project directory so this script works from any folder
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR" || {
  echo "✗ Could not open the Jarvis folder. Run this from inside the project."
  exit 1
}

PROFILE_DIR="$HOME/.jarvis-chrome"
PORT=5173
DEBUG_PORT=9222
APP_URL="http://localhost:$PORT"
OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
IS_WIN=0
case "$OS_NAME" in
  MINGW*|MSYS*|CYGWIN*) IS_WIN=1 ;;
esac

stop_earlier_jarvis() {
  if [ "$IS_WIN" -eq 1 ]; then
    powershell.exe -NoProfile -Command "
      Get-NetTCPConnection -LocalPort $PORT -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique |
        ForEach-Object { Stop-Process -Id \$_ -Force -ErrorAction SilentlyContinue }
      Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { \$_.Name -eq 'chrome.exe' -and \$_.CommandLine -like '*.jarvis-chrome*' } |
        ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -ErrorAction SilentlyContinue }
    " >/dev/null 2>&1 || true
  else
    if command -v lsof >/dev/null 2>&1; then
      lsof -ti ":$PORT" | xargs kill -9 >/dev/null 2>&1 || true
    elif command -v fuser >/dev/null 2>&1; then
      fuser -k "${PORT}/tcp" >/dev/null 2>&1 || true
    fi
    pkill -f "$PROFILE_DIR" >/dev/null 2>&1 || true
  fi
}

find_chrome_win() {
  local candidates=(
    "/c/Program Files/Google/Chrome/Application/chrome.exe"
    "/c/Program Files (x86)/Google/Chrome/Application/chrome.exe"
  )
  if [ -n "${LOCALAPPDATA:-}" ]; then
    local local_app
    local_app="$(cygpath -u "$LOCALAPPDATA" 2>/dev/null || echo "$LOCALAPPDATA")"
    candidates+=("$local_app/Google/Chrome/Application/chrome.exe")
  fi
  for p in "${candidates[@]}"; do
    if [ -x "$p" ]; then
      echo "$p"
      return 0
    fi
  done
  command -v chrome 2>/dev/null || command -v chrome.exe 2>/dev/null || return 1
}

VITE_PID=""
CHROME_PID=""
CLEANED_UP=0

cleanup() {
  if [ "$CLEANED_UP" -eq 1 ]; then
    return
  fi
  CLEANED_UP=1
  echo ""
  echo "Stopping Jarvis..."
  if [ -n "$VITE_PID" ] && kill -0 "$VITE_PID" >/dev/null 2>&1; then
    kill "$VITE_PID" >/dev/null 2>&1 || true
    wait "$VITE_PID" >/dev/null 2>&1 || true
  fi
  stop_earlier_jarvis
}

trap cleanup INT TERM EXIT

# Ensure gemini-key.txt exists before Vite starts (kept out of git)
[ -f "gemini-key.txt" ] || : > gemini-key.txt

# Install dependencies if missing
if [ ! -d "node_modules" ]; then
  echo "Installing packages..."
  if ! npm install; then
    echo "✗ Package install failed — Check your internet connection and run npm run jarvis again."
    exit 1
  fi
fi

# Stop any earlier Jarvis server or Jarvis Chrome window
stop_earlier_jarvis
sleep 0.5

# Start Vite fresh so any edited gemini-key.txt is picked up
npx vite --port "$PORT" --strictPort &
VITE_PID=$!

# Wait until Vite responds on localhost:5173
READY=0
for _ in $(seq 1 40); do
  if ! kill -0 "$VITE_PID" >/dev/null 2>&1; then
    echo "✗ Jarvis server stopped early — Close anything using port $PORT and run npm run jarvis again."
    exit 1
  fi
  if node -e "fetch('$APP_URL').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.25
done

if [ "$READY" -ne 1 ]; then
  echo "✗ Jarvis server did not start in time — Check the terminal errors above and try again."
  exit 1
fi

# Open Chrome in its own dedicated window and profile
if [ "$IS_WIN" -eq 1 ]; then
  CHROME_BIN="$(find_chrome_win || true)"
  if [ -z "$CHROME_BIN" ]; then
    echo "✗ Google Chrome not found — Install Google Chrome and run npm run jarvis again."
    exit 1
  fi
  WIN_PROFILE="$(cygpath -w "$PROFILE_DIR" 2>/dev/null || echo "$PROFILE_DIR")"
  "$CHROME_BIN" \
    --user-data-dir="$WIN_PROFILE" \
    --app="$APP_URL" \
    --start-fullscreen \
    --remote-debugging-port="$DEBUG_PORT" \
    --autoplay-policy=no-user-gesture-required \
    --disable-background-timer-throttling \
    --disable-renderer-backgrounding \
    --disable-backgrounding-occluded-windows >/dev/null 2>&1 &
  CHROME_PID=$!
elif [ "$OS_NAME" = "Darwin" ]; then
  if ! open -na "Google Chrome" --args \
    --user-data-dir="$PROFILE_DIR" \
    --app="$APP_URL" \
    --start-fullscreen \
    --remote-debugging-port="$DEBUG_PORT" \
    --autoplay-policy=no-user-gesture-required \
    --disable-background-timer-throttling \
    --disable-renderer-backgrounding \
    --disable-backgrounding-occluded-windows; then
    echo "✗ Could not open Google Chrome — Make sure Google Chrome is installed in Applications."
    exit 1
  fi
else
  CHROME_BIN="$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)"
  if [ -z "$CHROME_BIN" ]; then
    echo "✗ Google Chrome not found — Install Google Chrome and run npm run jarvis again."
    exit 1
  fi
  "$CHROME_BIN" \
    --user-data-dir="$PROFILE_DIR" \
    --app="$APP_URL" \
    --start-fullscreen \
    --remote-debugging-port="$DEBUG_PORT" \
    --autoplay-policy=no-user-gesture-required \
    --disable-background-timer-throttling \
    --disable-renderer-backgrounding \
    --disable-backgrounding-occluded-windows >/dev/null 2>&1 &
  CHROME_PID=$!
fi

wait "$VITE_PID"
