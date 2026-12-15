const URL_CANDIDATE_RE = /(?:https?:\/\/|www\.)[^\s<>"']+/gi;
const ALLOWED_PRECEDING_RE = /[\s(\[{"'<,;]/;
const TRAILING_PUNCT_RE = /[.,;:!?'"`>]/;
const BRACKET_PAIRS = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
]);

function countChar(str, ch) {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === ch) count++;
  }
  return count;
}

function trimTrailingPunctuation(raw) {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (TRAILING_PUNCT_RE.test(ch)) {
      end--;
      continue;
    }
    const open = BRACKET_PAIRS.get(ch);
    if (open) {
      const slice = raw.slice(0, end);
      if (countChar(slice, ch) > countChar(slice, open)) {
        end--;
        continue;
      }
    }
    break;
  }
  return {
    url: raw.slice(0, end),
    trailing: raw.slice(end),
  };
}

/**
 * Validate and normalize a candidate URL.
 * Only allows http: and https: schemes; prepends https:// for bare www. URLs.
 * Returns normalized href string or null if invalid/unsafe.
 */
export function normalizeSafeNoteUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^www\./i.test(candidate)) {
    candidate = `https://${candidate}`;
  } else if (!/^https?:\/\//i.test(candidate)) {
    return null;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname;
    if (!host || (!host.includes('.') && host.toLowerCase() !== 'localhost')) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Split plain text into ordered text and safe link tokens,
 * preserving all whitespace, line breaks, and non-link characters.
 */
export function tokenizeNoteLinks(text) {
  if (typeof text !== 'string' || text.length === 0) return [];

  const tokens = [];
  let lastIndex = 0;
  URL_CANDIDATE_RE.lastIndex = 0;

  let match;
  while ((match = URL_CANDIDATE_RE.exec(text)) !== null) {
    const start = match.index;
    if (start > 0 && !ALLOWED_PRECEDING_RE.test(text[start - 1])) {
      continue;
    }

    const { url, trailing } = trimTrailingPunctuation(match[0]);
    const href = normalizeSafeNoteUrl(url);
    if (!href) {
      continue;
    }

    if (start > lastIndex) {
      tokens.push({ type: 'text', value: text.slice(lastIndex, start) });
    }
    tokens.push({ type: 'link', text: url, href });
    lastIndex = start + url.length;
    if (trailing.length > 0) {
      // Advance regex past the matched candidate; trailing chars will be
      // included in the next text slice (or matched if another URL follows).
      URL_CANDIDATE_RE.lastIndex = start + url.length;
    }
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', value: text.slice(lastIndex) });
  }

  return tokens;
}

/**
 * Extract unique validated links from note text in order of first appearance.
 */
export function extractNoteLinks(text) {
  const seen = new Set();
  const links = [];
  for (const token of tokenizeNoteLinks(text)) {
    if (token.type !== 'link' || seen.has(token.href)) continue;
    seen.add(token.href);
    links.push({ text: token.text, href: token.href });
  }
  return links;
}
