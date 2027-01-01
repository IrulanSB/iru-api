/**
 * Deterministic content-quality filter (no AI, no network).
 *
 * Normalizes text (NFKC, zero-width/control stripping, whitespace collapse,
 * lowercase, homoglyph + common leet substitutions), scans a downloaded
 * multilingual disallowed-term lexicon (LDNOOBW, CC BY 4.0; see NOTICE.md)
 * plus heuristics for links, repeated characters, excessive caps/emoji,
 * phone/email/social handles and length limits.
 *
 * Results only contain reason codes and counts — matched terms are NEVER
 * returned, stored or logged.
 */
import lexiconAsset from './assets/lexicon.json';

export type FilterVerdict = 'clean' | 'suspicious' | 'reject';

export const FILTER_REASON_CODES = [
  'lexicon_match',
  'excessive_links',
  'links_present',
  'contact_spam',
  'contact_info',
  'repeated_characters',
  'excessive_caps',
  'excessive_emoji',
  'length_limit',
  'excessive_length',
] as const;

export type FilterReasonCode = (typeof FILTER_REASON_CODES)[number];

const SEVERE_REASONS: ReadonlySet<FilterReasonCode> = new Set([
  'lexicon_match',
  'excessive_links',
  'contact_spam',
]);

export interface Lexicon {
  /** Single-token normalized terms (word-boundary matched). */
  single: Set<string>;
  /** Multi-token normalized phrases. */
  phrases: string[];
  /** Non-ASCII terms (matched as substrings, e.g. CJK/Thai without spaces). */
  substrings: string[];
  /** Total raw entries accepted into the lexicon. */
  size: number;
  /** Source/license metadata copied from the asset. */
  source: string;
  license: string;
}

export interface ContentFilterField {
  name?: string;
  text: string;
  maxLength?: number;
}

export interface ContentFilterResult {
  verdict: FilterVerdict;
  /** True when the submission must be rejected (HTTP 422). */
  reject: boolean;
  /** True when the submission should be held for review (status in_review). */
  held: boolean;
  reasonCodes: FilterReasonCode[];
  /** Safe numeric counters only — never matched terms or contexts. */
  stats: {
    fieldsScanned: number;
    charsScanned: number;
    links: number;
    emails: number;
    phones: number;
    socialHandles: number;
    repeatedRuns: number;
    capsFields: number;
    emojiCount: number;
  };
}

export interface FilterOptions {
  /** Custom lexicon (tests / callers). Defaults to the bundled asset lexicon. */
  lexicon?: Lexicon;
  /** Convenience for tests: synthetic entries used instead of the bundled asset. */
  entries?: Iterable<string>;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

const ZERO_WIDTH_AND_BIDI_RE =
  /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const EDGE_CONTROL_RE = /[\r\n\t]/g;

/**
 * Common cross-script lookalikes mapped onto Latin letters (applied after
 * lowercase + NFKC). These are character shapes, not disallowed terms.
 */
const HOMOGLYPHS: Record<string, string> = {
  // Cyrillic
  '\u0430': 'a', '\u0431': 'b', '\u0432': 'b', '\u0433': 'r', '\u0434': 'd',
  '\u0435': 'e', '\u0451': 'e', '\u0436': 'zh', '\u0437': '3', '\u0438': 'u',
  '\u0439': 'u', '\u043A': 'k', '\u043B': 'n', '\u043C': 'm', '\u043D': 'h',
  '\u043E': 'o', '\u043F': 'n', '\u0440': 'p', '\u0441': 'c', '\u0442': 't',
  '\u0443': 'y', '\u0444': 'f', '\u0445': 'x', '\u0446': 'u', '\u0447': '4',
  '\u0448': 'w', '\u0449': 'w', '\u044A': 'b', '\u044B': 'bl', '\u044C': 'b',
  '\u044D': 'e', '\u044E': 'io', '\u044F': 'r', '\u0454': 'e', '\u0456': 'i',
  '\u0457': 'i', '\u0458': 'j', '\u0455': 's', '\u0459': 'lb', '\u045A': 'n',
  '\u045B': 'h', '\u045C': 'k', '\u045E': 'y', '\u045F': 'dz', '\u0491': 'r',
  '\u04BB': 'h', '\u0501': 'd', '\u051B': 'q', '\u051D': 'w',
  // Greek
  '\u03B1': 'a', '\u03B2': 'b', '\u03B3': 'y', '\u03B4': 'd', '\u03B5': 'e',
  '\u03B6': 'z', '\u03B7': 'n', '\u03B8': 'o', '\u03B9': 'i', '\u03BA': 'k',
  '\u03BB': 'l', '\u03BC': 'm', '\u03BD': 'v', '\u03BE': 'x', '\u03BF': 'o',
  '\u03C0': 'p', '\u03C1': 'p', '\u03C2': 's', '\u03C3': 'o', '\u03C4': 't',
  '\u03C5': 'u', '\u03C6': 'f', '\u03C7': 'x', '\u03C8': 'wp', '\u03C9': 'w',
  // Latin lookalike / misc
  '\u00E6': 'ae', '\u0153': 'oe', '\u00F8': 'o', '\u0142': 'l', '\u0111': 'd',
  '\u0127': 'h', '\u0131': 'i', '\u0138': 'k', '\u00DF': 'ss',
  // Fullwidth-ish punctuation normalized by NFKC already; common symbols
  '\u00A0': ' ',
};

/** Leetspeak / common character substitutions used for lexical matching. */
const LEET: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '6': 'g',
  '7': 't',
  '8': 'b',
  '9': 'g',
  '@': 'a',
  $: 's',
  '!': 'i',
  '|': 'i',
  '+': 't',
};

function mapChars(text: string, table: Record<string, string>): string {
  let out = '';
  for (const ch of text) out += table[ch] ?? ch;
  return out;
}

const LETTER_CHAR_RE = /^\p{L}$/u;

const LEET_TOKEN_RE = /[\p{L}\p{N}@$!|+]+/gu;

function applyLeetToken(token: string): string {
  const chars = [...token];
  const isLetter = (ch: string | undefined) => typeof ch === 'string' && LETTER_CHAR_RE.test(ch);
  // Digits only fold inside tokens that also contain a letter. Pure numeric
  // values ("455", "8008", "7175") must never become words like "ass"/"boob"/"tits".
  const hasLetter = chars.some((ch) => isLetter(ch));
  let out = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const prev = chars[i - 1];
    const next = chars[i + 1];
    if (ch >= '0' && ch <= '9') {
      out += hasLetter ? (LEET[ch] ?? ch) : ch;
    } else if (ch === '@' || ch === '$') {
      out += isLetter(next) ? (LEET[ch] ?? ch) : ch;
    } else if (ch === '!' || ch === '|' || ch === '+') {
      out += isLetter(prev) && isLetter(next) ? (LEET[ch] ?? ch) : ch;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Applies leet substitutions contextually so normal punctuation (e.g. a
 * trailing "!!") is not folded into letters and pure numbers stay numbers:
 * digits fold only in tokens containing a letter ("m0ck" -> "mock",
 * "a55" -> "ass"), symbols only when adjacent to letters ("sh!t" -> "shit").
 */
function applyLeet(text: string): string {
  return text.replace(LEET_TOKEN_RE, applyLeetToken);
}

/** Plain normalized text for heuristics (keeps punctuation/emoji/@). */
export function normalizePlainText(input: string): string {
  if (typeof input !== 'string' || !input) return '';
  let text = input.normalize('NFKC');
  text = text.replace(ZERO_WIDTH_AND_BIDI_RE, '');
  text = text.replace(CONTROL_RE, ' ');
  text = text.replace(EDGE_CONTROL_RE, ' ');
  text = text.toLowerCase();
  text = mapChars(text, HOMOGLYPHS);
  text = text.replace(/\s+/gu, ' ').trim();
  return text;
}

/**
 * Lexical form: plain normalization + leet/homoglyph folding + non-alphanumeric
 * folded to spaces. Used for both lexicon terms and input scanning.
 */
export function normalizeLexicalText(input: string): string {
  const plain = normalizePlainText(input);
  if (!plain) return '';
  let text = applyLeet(plain);
  // Keep Unicode letters/numbers; everything else becomes a separator.
  text = text.replace(/[^\p{L}\p{N}]+/gu, ' ');
  return text.replace(/\s+/gu, ' ').trim();
}

function collapseRepeats(token: string): string {
  let out = '';
  let prev = '';
  for (const ch of token) {
    if (ch !== prev) out += ch;
    prev = ch;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lexicon
// ---------------------------------------------------------------------------

function hasNonAscii(text: string): boolean {
  return /[^\x00-\x7F]/.test(text);
}

/** Builds a searchable lexicon from raw entries (deduplicated + normalized). */
export function buildLexicon(
  entries: Iterable<string>,
  meta: { source?: string; license?: string } = {},
): Lexicon {
  const single = new Set<string>();
  const phraseSet = new Set<string>();
  const substringSet = new Set<string>();
  let size = 0;
  for (const raw of entries) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizeLexicalText(raw);
    if (!normalized) continue;
    const chars = [...normalized.replace(/ /g, '')];
    const nonAscii = hasNonAscii(normalized);
    // Keep the list broad but avoid single-character or 2-char Latin false positives.
    const minLen = nonAscii ? 2 : 3;
    if (chars.length < minLen) continue;
    size += 1;
    if (nonAscii) {
      if (normalized.includes(' ')) phraseSet.add(normalized);
      else substringSet.add(normalized);
      if (!normalized.includes(' ')) single.add(normalized);
    } else if (normalized.includes(' ')) {
      phraseSet.add(normalized);
    } else {
      single.add(normalized);
    }
  }
  return {
    single,
    phrases: [...phraseSet].sort(),
    substrings: [...substringSet].sort(),
    size,
    source: meta.source ?? '',
    license: meta.license ?? '',
  };
}

interface LexiconAssetShape {
  source?: unknown;
  license?: unknown;
  entries?: unknown;
}

function loadBundledLexicon(): Lexicon {
  const asset = lexiconAsset as LexiconAssetShape;
  const entries = Array.isArray(asset.entries)
    ? asset.entries.filter((item): item is string => typeof item === 'string')
    : [];
  return buildLexicon(entries, {
    source: typeof asset.source === 'string' ? asset.source : '',
    license: typeof asset.license === 'string' ? asset.license : '',
  });
}

/** Bundled lexicon parsed once from src/assets/lexicon.json. */
export const DEFAULT_LEXICON: Lexicon = loadBundledLexicon();

/** Returns true if the normalized text contains a lexicon entry (boolean only). */
export function containsLexiconTerm(text: string, lexicon: Lexicon = DEFAULT_LEXICON): boolean {
  const lexical = normalizeLexicalText(text);
  if (!lexical || lexicon.size === 0) return false;
  const tokens = lexical.split(' ');
  const collapsed = tokens.map(collapseRepeats);
  const padded = ` ${tokens.join(' ')} `;
  const paddedCollapsed = ` ${collapsed.join(' ')} `;
  for (const token of tokens) {
    if (lexicon.single.has(token)) return true;
  }
  for (const token of collapsed) {
    if (lexicon.single.has(token)) return true;
  }
  for (const phrase of lexicon.phrases) {
    if (padded.includes(` ${phrase} `) || paddedCollapsed.includes(` ${collapsePhrases(phrase)} `)) {
      return true;
    }
  }
  for (const term of lexicon.substrings) {
    if (lexical.includes(term)) return true;
  }
  return false;
}

function collapsePhrases(phrase: string): string {
  return phrase.split(' ').map(collapseRepeats).join(' ');
}

// ---------------------------------------------------------------------------
// Heuristics
// ---------------------------------------------------------------------------

const LINK_RE =
  /https?:\/\/[^\s<>"'`]+|\bwww\.[^\s<>"'`]+|(?<![a-z0-9@._-])(?:[a-z0-9-]+\.)+(?:com|net|org|io|gg|xyz|info|biz|ru|cn|uk|de|fr|jp|link|site|online|store|shop|me|tv|co|app|dev|club|top|live|fun|icu|vip|pro|cc|ws|tk|ml|ga|cf|gq)(?:\/[^\s<>"'`]*)?/gi;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
// Phone-like structure only: international + prefixes, parenthesized area codes,
// 3-3-4 NANP-style groups (optional leading 1), or contiguous 10-15 digit numbers.
// Deliberately does NOT match arbitrary hyphenated numeric ranges/triples like
// "100-200-300" or "500-1000-2000".
const PHONE_CANDIDATE_RE =
  /(?<![\d])(?:\+\d(?:[\s().-]{0,2}\d){9,14}|\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]?\d{4}|(?:1[\s.-])?\d{3}[\s.-]\d{3}[\s.-]\d{4}|\d{10,15})(?!\d)/g;
const SOCIAL_HANDLE_RE = /(?<![a-z0-9._%+-])@[a-z0-9_]{3,30}\b/gi;
const SOCIAL_PLATFORM_RE =
  /\b(?:discord\.gg|discord(?:app)?\.com\/invite|t\.me|telegram\.me|instagram\.com|twitter\.com|x\.com|reddit\.com\/(?:user|u)|wa\.me|snapchat\.com|tiktok\.com)\b/gi;
const REPEATED_CHAR_RE = /(.)\1{4,}/gu;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;
const LETTER_RE = /\p{L}/gu;
const UPPER_RE = /\p{Lu}/gu;

const LINK_REJECT_THRESHOLD = 5;
const CAPS_MIN_LETTERS = 16;
const CAPS_MIN_UPPER = 12;
const CAPS_RATIO = 0.6;
const EMOJI_MIN_COUNT = 6;
const EMOJI_MIN_RATIO_COUNT = 3;
const EMOJI_RATIO = 0.2;
const TOTAL_TEXT_LIMIT = 16000;

function countMatches(re: RegExp, text: string): number {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const matcher = new RegExp(re.source, flags);
  let count = 0;
  while (matcher.exec(text) !== null) {
    count += 1;
    if (count > 10000) break;
  }
  return count;
}

function countPhoneNumbers(plain: string): number {
  const matcher = new RegExp(PHONE_CANDIDATE_RE.source, PHONE_CANDIDATE_RE.flags);
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(plain)) !== null) {
    const digits = match[0].replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 15) count += 1;
    if (match.index === matcher.lastIndex) matcher.lastIndex += 1;
    if (count > 1000) break;
  }
  return count;
}

function isRepeatedRun(match: string): boolean {
  // Ignore runs of spaces (already collapsed) — only visible characters count.
  return match.trim().length > 0;
}

function normalizeFields(
  input: string | readonly ContentFilterField[] | readonly string[] | Record<string, unknown>,
): ContentFilterField[] {
  if (typeof input === 'string') return [{ text: input }];
  if (Array.isArray(input)) {
    const out: ContentFilterField[] = [];
    for (const item of input) {
      if (typeof item === 'string') out.push({ text: item });
      else if (item && typeof item === 'object' && typeof (item as ContentFilterField).text === 'string') {
        const field = item as ContentFilterField;
        out.push({ name: field.name, text: field.text, maxLength: field.maxLength });
      }
    }
    return out;
  }
  if (input && typeof input === 'object') {
    const out: ContentFilterField[] = [];
    for (const [name, value] of Object.entries(input as Record<string, unknown>)) {
      if (typeof value === 'string') out.push({ name, text: value });
      else if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (typeof item === 'string') out.push({ name: `${name}[${index}]`, text: item });
        });
      }
    }
    return out;
  }
  return [];
}

/**
 * Runs the deterministic filter over all supplied free-text fields.
 * Never includes matched terms or snippets in the result.
 */
export function filterContent(
  input: string | readonly ContentFilterField[] | readonly string[] | Record<string, unknown>,
  options: FilterOptions = {},
): ContentFilterResult {
  const lexicon =
    options.lexicon ?? (options.entries ? buildLexicon(options.entries) : DEFAULT_LEXICON);
  const fields = normalizeFields(input);
  const reasons = new Set<FilterReasonCode>();
  const stats: ContentFilterResult['stats'] = {
    fieldsScanned: fields.length,
    charsScanned: 0,
    links: 0,
    emails: 0,
    phones: 0,
    socialHandles: 0,
    repeatedRuns: 0,
    capsFields: 0,
    emojiCount: 0,
  };

  let totalLength = 0;
  for (const field of fields) {
    const raw = field.text;
    if (typeof raw !== 'string' || !raw) continue;
    const charLength = [...raw].length;
    stats.charsScanned += charLength;
    totalLength += charLength;
    if (field.maxLength != null && charLength > field.maxLength) reasons.add('length_limit');

    const plain = normalizePlainText(raw);
    if (!plain) continue;

    if (containsLexiconTerm(raw, lexicon)) reasons.add('lexicon_match');

    // Scan once on the NFKC-normalized, lowercased text to avoid double counting.
    const plainLinks = countMatches(LINK_RE, plain);
    stats.links += plainLinks;

    const emails = countMatches(EMAIL_RE, plain);
    stats.emails += emails;
    // Remove email tokens before phone scanning so digits in addresses don't double count.
    const withoutEmails = plain.replace(new RegExp(EMAIL_RE.source, EMAIL_RE.flags), ' ');
    const phones = countPhoneNumbers(withoutEmails);
    stats.phones += phones;
    const handles =
      countMatches(SOCIAL_HANDLE_RE, plain) + countMatches(SOCIAL_PLATFORM_RE, plain);
    stats.socialHandles += handles;

    let repeats = 0;
    const repeatMatcher = new RegExp(REPEATED_CHAR_RE.source, REPEATED_CHAR_RE.flags);
    let repeatMatch: RegExpExecArray | null;
    while ((repeatMatch = repeatMatcher.exec(plain)) !== null) {
      if (isRepeatedRun(repeatMatch[0])) repeats += 1;
    }
    stats.repeatedRuns += repeats;

    const letters = countMatches(LETTER_RE, raw);
    const upper = countMatches(UPPER_RE, raw);
    if (letters >= CAPS_MIN_LETTERS && upper >= CAPS_MIN_UPPER && upper / letters >= CAPS_RATIO) {
      stats.capsFields += 1;
      reasons.add('excessive_caps');
    }

    const emoji = countMatches(EMOJI_RE, raw);
    stats.emojiCount += emoji;
    const visibleChars = [...raw.replace(/\s+/gu, '')].length;
    if (
      emoji >= EMOJI_MIN_COUNT ||
      (emoji >= EMOJI_MIN_RATIO_COUNT && emoji / Math.max(1, visibleChars) >= EMOJI_RATIO)
    ) {
      reasons.add('excessive_emoji');
    }
  }

  if (stats.links >= LINK_REJECT_THRESHOLD) reasons.add('excessive_links');
  else if (stats.links > 0) reasons.add('links_present');

  const contactTypes =
    (stats.emails > 0 ? 1 : 0) + (stats.phones > 0 ? 1 : 0) + (stats.socialHandles > 0 ? 1 : 0);
  const totalContacts = stats.emails + stats.phones + stats.socialHandles;
  if (totalContacts >= 3 || contactTypes >= 2) reasons.add('contact_spam');
  else if (totalContacts > 0) reasons.add('contact_info');

  if (stats.repeatedRuns > 0) reasons.add('repeated_characters');
  if (totalLength > TOTAL_TEXT_LIMIT) reasons.add('excessive_length');

  const reasonCodes = FILTER_REASON_CODES.filter((code) => reasons.has(code));
  const hasSevere = reasonCodes.some((code) => SEVERE_REASONS.has(code));
  const verdict: FilterVerdict = hasSevere
    ? 'reject'
    : reasonCodes.length > 0
      ? 'suspicious'
      : 'clean';

  return {
    verdict,
    reject: verdict === 'reject',
    held: verdict === 'suspicious',
    reasonCodes,
    stats,
  };
}

// ---------------------------------------------------------------------------
// Field collection helpers
// ---------------------------------------------------------------------------

const COMMENTARY_KEYS = [
  'turnOrder',
  'macros',
  'statPriorities',
  'matchups',
  'weakness',
  'whenToUse',
  'gate',
  'mandatory',
  'anointNotes',
  'relicNotes',
  'changelog',
] as const;

export const SUBMISSION_TEXT_LIMITS: Record<string, number> = {
  title: 70,
  credit: 60,
  era: 40,
  summary: 160,
  strategy: 4000,
  turnOrder: 1200,
  macros: 1200,
  statPriorities: 800,
  matchups: 800,
  weakness: 600,
  whenToUse: 500,
  gate: 800,
  mandatory: 800,
  anointNotes: 800,
  relicNotes: 800,
  changelog: 400,
  contentWarning: 200,
  tag: 40,
  buildNotes: 2000,
  slotNotes: 500,
};

export interface SubmissionFilterTexts {
  title?: unknown;
  credit?: unknown;
  era?: unknown;
  summary?: unknown;
  strategy?: unknown;
  tags?: unknown;
  contentWarnings?: unknown;
  build?: unknown;
  [key: string]: unknown;
}

/**
 * Collects all free-text fields that must be filtered: title, credit, era,
 * summary, strategy, optional commentary (turn order, macros, stat
 * priorities, notes, etc.), tags, content warnings, build notes/slot notes.
 */
export function collectSubmissionFilterFields(
  meta: SubmissionFilterTexts,
  build?: unknown,
): ContentFilterField[] {
  const fields: ContentFilterField[] = [];
  const push = (name: string, value: unknown, maxLength?: number) => {
    if (typeof value === 'string' && value.trim()) {
      fields.push({ name, text: value, maxLength });
    }
  };
  push('title', meta.title, SUBMISSION_TEXT_LIMITS.title);
  push('credit', meta.credit, SUBMISSION_TEXT_LIMITS.credit);
  push('era', meta.era, SUBMISSION_TEXT_LIMITS.era);
  push('summary', meta.summary, SUBMISSION_TEXT_LIMITS.summary);
  push('strategy', meta.strategy, SUBMISSION_TEXT_LIMITS.strategy);
  for (const key of COMMENTARY_KEYS) {
    push(key, meta[key], SUBMISSION_TEXT_LIMITS[key]);
  }
  if (Array.isArray(meta.tags)) {
    meta.tags.forEach((tag, index) => {
      push(`tags[${index}]`, tag, SUBMISSION_TEXT_LIMITS.tag);
    });
  }
  if (Array.isArray(meta.contentWarnings)) {
    meta.contentWarnings.forEach((warning, index) => {
      push(`contentWarnings[${index}]`, warning, SUBMISSION_TEXT_LIMITS.contentWarning);
    });
  }
  if (build && typeof build === 'object' && !Array.isArray(build)) {
    const b = build as Record<string, unknown>;
    push('build.name', b.name, 120);
    push('build.notes', b.notes, SUBMISSION_TEXT_LIMITS.buildNotes);
    if (Array.isArray(b.party)) {
      b.party.forEach((slot, index) => {
        if (!slot || typeof slot !== 'object') return;
        const s = slot as Record<string, unknown>;
        push(`build.party[${index}].notes`, s.notes, SUBMISSION_TEXT_LIMITS.slotNotes);
        const nether = s.nether;
        if (nether && typeof nether === 'object' && !Array.isArray(nether)) {
          const n = nether as Record<string, unknown>;
          push(`build.party[${index}].nether.note`, n.note, SUBMISSION_TEXT_LIMITS.slotNotes);
        }
      });
    }
  }
  return fields;
}
