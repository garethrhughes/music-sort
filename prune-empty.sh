#!/usr/bin/env bash
# Remove directories that contain no music files (recursively).
# Skips the _sorted/ tree so post-sort output is left alone.
#
# Usage:  ./prune-empty.sh <root>            # dry run, prints what would go
#         ./prune-empty.sh <root> --apply    # actually delete

set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <root> [--apply]" >&2
  exit 1
fi

ROOT="$1"
APPLY="${2:-}"

if [[ ! -d "$ROOT" ]]; then
  echo "Not a directory: $ROOT" >&2
  exit 1
fi

# Keep this in sync with index.js AUDIO_EXT.
EXTS=(mp3 flac m4a aac ogg opus wav wma aiff aif alac)

# Build a -iname '*.ext' -o ... clause for find.
name_clause=()
for ext in "${EXTS[@]}"; do
  name_clause+=( -iname "*.${ext}" -o )
done
unset 'name_clause[${#name_clause[@]}-1]'  # drop trailing -o

# Returns 0 if the directory contains at least one music file (recursively).
has_music() {
  local dir="$1"
  find "$dir" -type f \( "${name_clause[@]}" \) -print -quit 2>/dev/null | grep -q .
}

# Walk depth-first so children get evaluated before parents.
# -path prune skips the _sorted tree entirely.
removed=0
kept=0
while IFS= read -r -d '' dir; do
  if [[ "$dir" == "$ROOT" ]]; then continue; fi
  if has_music "$dir"; then
    kept=$((kept + 1))
    continue
  fi
  removed=$((removed + 1))
  if [[ "$APPLY" == "--apply" ]]; then
    echo "rm -rf $dir"
    rm -rf -- "$dir"
  else
    echo "would remove: $dir"
  fi
done < <(find "$ROOT" -path "*/_sorted" -prune -o -type d -depth -print0)

echo
if [[ "$APPLY" == "--apply" ]]; then
  echo "Removed $removed directories (kept $kept with music)."
else
  echo "Dry run: $removed directories would be removed, $kept kept. Re-run with --apply to delete."
fi
