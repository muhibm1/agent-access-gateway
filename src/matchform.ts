const ZERO_WIDTH = /[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯︀-️﻿]/g;

/** Look-alike letters from other scripts that render as Latin ones. Enough to stop a Cyrillic "е" posing as "e"; not a full confusables table. */
const CONFUSABLES: Record<string, string> = {
  "а": "a", "в": "b", "с": "c", "ԁ": "d", "е": "e", "ё": "e", "һ": "h", "і": "i", "ї": "i", "ј": "j", "к": "k", "ӏ": "l", "м": "m", "н": "h", "о": "o", "р": "p", "ԛ": "q", "г": "r", "ѕ": "s", "т": "t", "у": "y", "ԝ": "w", "х": "x",
  "α": "a", "β": "b", "ε": "e", "η": "n", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x", "ϲ": "c",
  "ı": "i", "ɑ": "a", "ɡ": "g", "ℓ": "l", "ø": "o",
};

/**
 * The form text is compared in: compatibility-normalised (full-width letters, ligatures and no-break
 * spaces become plain ones), invisible characters removed, look-alike letters mapped to Latin,
 * lower-cased, and with everything but letters and digits removed. "Critical", "CRITICAL", "1 - Critical"
 * and "crit​ical" all reduce to forms that contain "critical".
 */
export function matchForm(text: string): string {
  const base = text.normalize("NFKC").replace(ZERO_WIDTH, "").toLowerCase();
  let out = "";
  for (const ch of base.normalize("NFD")) {
    if (/\p{M}/u.test(ch)) continue;
    const mapped = CONFUSABLES[ch] ?? ch;
    if (/[a-z0-9]/.test(mapped)) out += mapped;
  }
  return out;
}
