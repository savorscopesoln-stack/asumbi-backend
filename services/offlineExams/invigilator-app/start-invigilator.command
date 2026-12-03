#!/bin/bash
# Invigilator app (macOS) - double-click to start. Keep this window open during the exam.
cd "$(dirname "$0")" || exit 1
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed on this Mac."
  echo "Install the LTS version from https://nodejs.org then double-click this file again."
  open "https://nodejs.org/en/download"
  read -r -p "Press Enter to close."
  exit 1
fi
node app.js
read -r -p "The invigilator app has stopped. Press Enter to close."
