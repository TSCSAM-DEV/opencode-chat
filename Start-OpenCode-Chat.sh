#!/usr/bin/env bash
# OpenCode Chat — Portable Linux & macOS Launcher
# Double-click this script in Files/Nautilus or run it from terminal:
#   ./Start-OpenCode-Chat.sh

set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"
APP="$ROOT/app"

NPM_GLOBAL_BIN="$(npm prefix -g 2>/dev/null)/bin"
if [ -d "$NPM_GLOBAL_BIN" ] && [[ ":$PATH:" != *":$NPM_GLOBAL_BIN:"* ]]; then
  export PATH="$PATH:$NPM_GLOBAL_BIN"
fi

notify() {
  local title="$1"
  local msg="$2"
  if command -v notify-send >/dev/null 2>&1; then
    notify-send "$title" "$msg" 2>/dev/null || true
  fi
  echo "  $msg"
}

show_error() {
  local title="$1"
  local msg="$2"
  if [ -t 1 ]; then
    echo ""
    echo "  [ERROR] $title"
    echo "  $msg"
    echo ""
    read -p "  Press Enter to exit..." _ 2>/dev/null || true
  elif command -v zenity >/dev/null 2>&1; then
    zenity --error --title="$title" --text="$msg" --width=420 2>/dev/null || true
  elif command -v kdialog >/dev/null 2>&1; then
    kdialog --error "$msg" --title "$title" 2>/dev/null || true
  elif command -v notify-send >/dev/null 2>&1; then
    notify-send -u critical "$title" "$msg" 2>/dev/null || true
  else
    echo "  [ERROR] $title: $msg"
  fi
  exit 1
}

ask_user() {
  local prompt_text="$1"
  local title="$2"

  if [ -t 0 ] && [ -t 1 ]; then
    echo ""
    echo "  $prompt_text"
    read -p "  [Y/n]: " ans
    case "$ans" in
      [nN][oO]|[nN]) return 1 ;;
      *) return 0 ;;
    esac
  elif command -v zenity >/dev/null 2>&1; then
    zenity --question --title="${title:-OpenCode Chat}" --text="$prompt_text" --width=450 2>/dev/null
    return $?
  elif command -v kdialog >/dev/null 2>&1; then
    kdialog --yesno "$prompt_text" --title "${title:-OpenCode Chat}" 2>/dev/null
    return $?
  else
    return 0
  fi
}

if [ ! -f "$APP/server/server.mjs" ]; then
  show_error "OpenCode Chat" "app/server/server.mjs was not found in $APP."
fi

if ! command -v node >/dev/null 2>&1; then
  show_error "Node.js Missing" "Node.js 20+ is required but not installed.\nPlease install Node.js from https://nodejs.org and try again."
fi

if ! command -v opencode >/dev/null 2>&1; then
  msg="OpenCode Engine (@opencode/cli) is required but not installed on your system.\nDo you want to download and install @opencode/cli globally via npm now?"
  if ask_user "$msg" "Install OpenCode Engine"; then
    echo ""
    echo "  Installing @opencode/cli globally..."
    if npm install -g @opencode/cli; then
      echo "  @opencode/cli installed successfully!"
    else
      echo "  Standard npm install failed, trying with sudo..."
      sudo npm install -g @opencode/cli
    fi
    if [ -d "$NPM_GLOBAL_BIN" ]; then
      export PATH="$NPM_GLOBAL_BIN:$PATH"
    fi
  else
    show_error "Missing Prerequisite" "OpenCode Engine (@opencode/cli) is required to run OpenCode Chat.\nInstall it using: npm install -g @opencode/cli"
  fi
fi

if ! command -v opencode >/dev/null 2>&1; then
  show_error "OpenCode Engine Missing" "opencode binary still not found on PATH after installation.\nTry running: npm install -g @opencode/cli"
fi

cd "$APP"

NEEDS_INSTALL=0
if [ -f "$APP/tools/check-deps.mjs" ]; then
  NEEDS_INSTALL="$(node "$APP/tools/check-deps.mjs" 2>/dev/null || echo 1)"
elif [ ! -d "node_modules/@opencode/client" ]; then
  NEEDS_INSTALL=1
fi

if [ "$NEEDS_INSTALL" = "1" ]; then
  msg="Project dependencies inside app/ need to be downloaded and installed.\nDo you want to install them now?"
  if ask_user "$msg" "Install Dependencies"; then
    notify "OpenCode Chat" "Downloading required dependencies..."
    echo "  Installing app dependencies..."
    if ! npm install --no-fund --no-audit; then
      show_error "Install Failed" "npm install failed. Check your internet connection and try again."
    fi
  else
    show_error "Missing Dependencies" "Project dependencies are required. Run 'npm install' inside app/."
  fi
fi

NEEDS_BUILD=0
if [ -f "$APP/tools/build-check.mjs" ]; then
  NEEDS_BUILD="$(node "$APP/tools/build-check.mjs" 2>/dev/null || echo 0)"
fi

if [ "$NEEDS_BUILD" = "1" ]; then
  notify "OpenCode Chat" "Building the app..."
  echo "  Building frontend..."
  if ! npm run build; then
    show_error "Build Failed" "npm run build failed."
  fi
fi

# No workspace is passed by default: the panel must not open its own source
# folder as a project. Only an explicit first argument becomes the workspace.
TARGET=""
if [ -n "$1" ] && [ -d "$1" ]; then
  TARGET="$(cd "$1" && pwd)"
fi

echo ""
echo "  App:     $APP"
if [ -n "$TARGET" ]; then
  echo "  Project: $TARGET"
else
  echo "  Project: (none — add a folder in the Projects dialog)"
fi
echo ""

if [ -f "$APP/tools/launch.mjs" ]; then
  if [ -n "$TARGET" ]; then
    exec node "$APP/tools/launch.mjs" --dir="$TARGET"
  else
    exec node "$APP/tools/launch.mjs"
  fi
else
  if [ -n "$TARGET" ]; then
    exec node "$APP/server/server.mjs" --prod --open --dir="$TARGET"
  else
    exec node "$APP/server/server.mjs" --prod --open
  fi
fi
