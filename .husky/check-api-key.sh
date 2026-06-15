#!/usr/bin/env sh
# Abort commit if a Voyage API key pattern is found in staged changes.
# Matches "pa-" at a word boundary followed by 32+ alphanumeric characters.
if git diff --cached | grep -E '^\+[^+]' | grep -qE '\bpa-[A-Za-z0-9]{32,}'; then
  echo "Commit blocked: Voyage API key pattern detected in staged changes."
  exit 1
fi
