#!/usr/bin/env node
/**
 * Downloads the multilingual LDNOOBW word lists and writes the local lexicon
 * asset consumed by the Worker content filter (src/assets/lexicon.json).
 *
 * Source: https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words
 * License: Creative Commons Attribution 4.0 International (CC BY 4.0) — see NOTICE.md.
 *
 * Usage: npm run lexicon
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT_FILE = path.join(ROOT, 'src', 'assets', 'lexicon.json');
const REPO = 'LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words';
const BASE = `https://raw.githubusercontent.com/${REPO}/master/`;
const LANGUAGES = [
  'ar', 'cs', 'da', 'de', 'en', 'eo', 'es', 'fa', 'fi', 'fil', 'fr',
  'fr-CA-u-sd-caqc', 'hi', 'hu', 'it', 'ja', 'kab', 'ko', 'nl', 'no', 'pl',
  'pt', 'ru', 'sv', 'th', 'tlh', 'tr', 'zh',
];

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'iru-api-lexicon-build' } });
  if (!res.ok) throw new Error(`GET ${url} failed (${res.status})`);
  return await res.text();
}

async function main() {
  const terms = new Set();
  for (const lang of LANGUAGES) {
    const text = await fetchText(`${BASE}${lang}`);
    for (const rawLine of text.split(/\r?\n/)) {
      const term = rawLine.trim();
      if (!term || term.startsWith('#')) continue;
      terms.add(term);
    }
  }
  if (terms.size === 0) throw new Error('Lexicon download produced no terms.');
  const payload = {
    source: `https://github.com/${REPO}`,
    license: 'CC-BY-4.0',
    attribution: 'LDNOOBW (List of Dirty, Naughty, Obscene, and Otherwise Bad Words)',
    languages: LANGUAGES,
    entries: [...terms].sort(),
  };
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 0) + '\n', 'utf8');
  console.log(`Wrote ${terms.size} lexicon entries from ${LANGUAGES.length} language lists -> ${path.relative(ROOT, OUT_FILE)}`);
}

main().catch((err) => {
  console.error(`fetch-lexicon: ${err.message}`);
  process.exitCode = 1;
});
