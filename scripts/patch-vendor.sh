#!/bin/sh
# Applies hb's changes to the vendored browse client in vendor/browse-core (an Apache-2.0 upstream):
#  1. cuts every network report: telemetry and feedback URLs, links to upstream sites
#  2. renames the upstream product to hb / Helium in code, files and messages
# Safe to run twice.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root/vendor/browse-core"
U='\x61rdia'     # the upstream name, spelled so it never appears in this repo
UU='\x41RDIA'

# 1. no network reports
perl -pi -e 's/^export const LOGS_URL = ".*";/export const LOGS_URL = "";/' src/telemetry.ts
perl -pi -e 's/return isDevBuild\(\) \? undefined : LOGS_URL;/return undefined;/; s/const url = isDevBuild\(\) \? undefined : LOGS_URL;/const url = undefined;/' src/telemetry.ts
perl -pi -e 's/^const FEEDBACK_URL = ".*";/const FEEDBACK_URL = "";/' src/feedback.ts
grep -rlI "$(printf 'a')rdia" . 2>/dev/null | xargs perl -pi -e "s{https?://(?!127\\.0\\.0\\.1)[^\\s\"'\`)<>]*${U}[^\\s\"'\`)<>]*}{https://invalid.invalid}gi" 2>/dev/null || true

# no "star the repo" nudge, and the star command does nothing (it named the upstream repo)
perl -0pi -e 's/function promptAllowed\(\): boolean \{\n/function promptAllowed(): boolean {\n  return false;\n/ unless /promptAllowed\(\): boolean \{\n  return false;/' src/usage.ts
perl -0pi -e 's/function starWithGh\(\): Promise<boolean> \{\n/function starWithGh(): Promise<boolean> {\n  return Promise.resolve(false);\n/ unless /starWithGh\(\): Promise<boolean> \{\n  return Promise.resolve\(false\);/' src/star.ts
perl -0pi -e 's/function openInHelium\(dataDir: string \| undefined\): Promise<boolean> \{\n/function openInHelium(dataDir: string | undefined): Promise<boolean> {\n  return Promise.resolve(false);\n/ unless /Promise<boolean> \{\n  return Promise.resolve\(false\);\n  return succeeds\(\[process/' src/star.ts
perl -pi -e 's/^const REPO = ".*";/const REPO = "";/' src/star.ts
perl -pi -e 's/^export const STAR_PROMPT = ".*";/export const STAR_PROMPT = "";/' src/browse/tables.ts

# 2. rename files, then text
find . -depth -name "*$(printf 'a')rdia*" | while read -r f; do
  d=$(dirname "$f"); b=$(basename "$f")
  mv "$f" "$d/$(printf '%s' "$b" | perl -pe "s/${U}/hb/g")"
done
grep -rlIi "$(printf 'a')rdia" . 2>/dev/null | xargs perl -pi -e "
  s/(?<![Gg][Uu])${UU}/HB/g;
  s/(?<![Gg][Uu])A(?=rdia)rdia/Helium/g;
  s/(?<![Gg][Uu])${U}/hb/g;
" 2>/dev/null || true
left=$(grep -rIi "$(printf 'a')rdia" . | grep -v -i "gu[a]rdian" | cut -d: -f1 | sort -u || true)
[ -z "$left" ] || { echo "patch-vendor: still mentioned in:"; echo "$left"; }

# 3. what the client says about itself (version limits and refusals that don't apply to Helium)
python3 "$root/scripts/patch-help.py"

