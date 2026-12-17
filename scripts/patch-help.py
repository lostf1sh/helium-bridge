#!/usr/bin/env python3
"""Fixes what the browse client says about itself, after the rename in patch-vendor.sh.

The upstream client also ran against its own browser, where a token policy and older engine versions refused some
DevTools methods. hb always talks to Helium's plain DevTools endpoint, where tests/browse-smoke.sh shows those
commands work, so the sentences about version limits and refusals are wrong here and are removed. Lean mode is
the one feature that needed the upstream engine: the help now says Helium doesn't have it.

The text is in the source's own form, where a line break inside a string is the two characters backslash and n.
Running it twice is fine: a rule whose replacement is already there counts as done. After the rules, any
sentence still naming an upstream version or its token policy fails the run: upstream changed that text, so
look at it again.
"""
import re
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent / "vendor" / "browse-core"

W = r"(?:\\n| )"  # a space or a line break inside a string
OPT = W + "?"

RULES = {
    "src/browse/help-text.ts": [
        (r"over the hb command's control connection \(Settings > \\\"Let the hb command control" + W + r"Helium\\\"\)",
         "over Helium's DevTools endpoint (hb setup turns it on)"),
        (r"Need Helium 0\.2\.49 or later:[^\"]*?stream enable\." + OPT, ""),
        (r"From 0\.2\.49 the hb command is a full DevTools client of Helium;[^\"]*?updating Helium fixes it\." + OPT, ""),
        (r"A `cdp` method an older Helium refuses" + W + r"fails the same way\." + OPT, ""),
        (r"download, wait --download and set permission \(and clipboard read\|write\) are the exception:[^\"]*?act on every profile\." + OPT, ""),
        (r"They fail with policy_refused" + W + r"and the reason `on the browser target`, updating Helium doesn't lift it, and the error says what to do instead\." + OPT, ""),
        (r"route needs Fetch\.enable: Helium 0\.2\.49 or later \(an older one refuses it, policy_refused\)\." + OPT, ""),
        (r" ?Page\.startScreencast needs Helium 0\.2\.49 or later; an older" + W + r"Helium refuses it \(policy_refused\), so take screenshots there\.", ""),
        (r" ?Needs Page\.startScreencast: Helium 0\.2\.49 or later \(an older one refuses it, policy_refused\)\.", ""),
        (r" ?Needs Helium 0\.2\.49 or later; an older Helium refuses it" + W + r"\(policy_refused\), so ask the user to choose the file there\.", ""),
        (r" Both send that method on the browser target," + W + r"which Helium's current engine blocks on purpose[^\"]*?ask the user to download it\.", ""),
        (W + r"Helium's current engine blocks that on the browser target on purpose \(policy_refused, reason `on the browser target`;" + W
         + r"updating doesn't lift it\), so ask the user to allow it when the site asks\. An Helium older than 0\.2\.49 refuses it too,"
         + W + r"with no reason, and updating fixes that\.", ""),
        (r" ?device, geo, offline, headers, credentials and media need Helium 0\.2\.49 or later; an older Helium" + W
         + r"refuses them \(policy_refused\), and the error says what to do instead\.", ""),
        (r" ?Needs (?:Tracing|CSS|Audits|Debugger):" + W + r"Helium 0\.2\.49 or later\.", ""),
        (r" ?Needs Helium 0\.2\.49" + W + r"or later; an older one refuses it \(policy_refused\), so take a `screenshot` there\.", ""),
        # lean mode needs an engine filter Helium doesn't have
        (r"through Helium's engine filter", "through an engine filter"),
        (r"When this Helium has no engine filter, or its token policy refuses lean mode, the page loads normally" + W
         + r"and the output says why \(data\.leanOff is lean_unsupported or policy_refused\)\.",
         r"Helium has no such filter yet, so the page loads normally\nand the output says so (data.leanOff is lean_unsupported)."),
        (r"; without it, or when the" + W + r"token policy refuses it, the tab loads normally and the output says why\)",
         "; Helium has none yet, so the tab loads normally and the output says so)"),
        (r"; on an Helium without it, or when the token policy refuses it, the reader tabs load normally\.",
         "; Helium has none yet, so the reader tabs load normally."),
        (r"; on an Helium without it, it fails with lean_unsupported and blocks nothing, and a token policy that refuses it fails with policy_refused\.",
         "; Helium has none yet, so it fails with lean_unsupported and blocks nothing."),
    ],
    "src/browse/remedies.ts": [
        (r"this Helium keeps the hb command away from a DevTools method; the message says whether Helium 0\.2\.49 or later allows it or Helium blocks it on purpose",
         "Helium refused a DevTools method this command needs; the message names it and says why"),
    ],
    "src/browse/commands/core.ts": [
        (r"host\), `hb call sites\.allowAds -p site=<that host>` trusts the site, where Helium offers that method \" \+\n\s*\"\(`hb methods` lists it\); then open the page again\"",
         "host), ask the user to trust the site in uBlock Origin; then open the page again\""),
    ],
    "src/browse/commands/settings.ts": [
        (r"\$\{LEAN_UNSUPPORTED\}; update Helium for its engine filter", "${LEAN_UNSUPPORTED}"),
    ],
    "src/browse/state/apptabs.ts": [
        (r"--profile needs a running Helium with control enabled \(not available over plain --port/--ws\)",
         "--profile isn't available in Helium: hb opens tabs in the profile of the window it drives"),
    ],
    "src/browse/daemon/names.ts": [
        (r"use `hb --skill` \(or `hb skills get --full`\) to print the skill, `hb skills install` to copy it",
         "use `hb skills get` to print the skill, `hb skills install` to copy it"),
    ],
}

missed = []
for rel, rules in RULES.items():
    path = root / rel
    text = path.read_text()
    for pattern, replacement in rules:
        new, n = re.subn(pattern, lambda _m, r=replacement: r, text)  # replacements are literal text
        if n == 0 and replacement and replacement not in text:
            missed.append(f"{rel}: {pattern[:90]}")
        text = new
    path.write_text(text)

leftover = []
for rel in RULES:
    for m in re.finditer(r"0\.2\.49|older Helium|Helium older|token policy", (root / rel).read_text()):
        leftover.append(f"{rel}: …{(root / rel).read_text()[max(0, m.start() - 60):m.end() + 40]}…")

if missed:
    print("patch-help: these rules matched nothing (upstream changed the text?):", *missed, sep="\n  ", file=sys.stderr)
if leftover:
    print("patch-help: still says:", *leftover, sep="\n  ", file=sys.stderr)
if missed or leftover:
    sys.exit(1)
