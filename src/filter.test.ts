import { describe, expect, it } from 'vitest';
import lexiconAsset from './assets/lexicon.json';
import {
  buildLexicon,
  collectSubmissionFilterFields,
  containsLexiconTerm,
  DEFAULT_LEXICON,
  filterContent,
  normalizeLexicalText,
  normalizePlainText,
} from './filter';

// Harmless synthetic lexicon entries; tests never use real disallowed terms.
const MOCK_TERMS = ['mockbadword', 'florp zing', 'zorptest'];
const mockLexicon = buildLexicon(MOCK_TERMS, { source: 'unit-test', license: 'MIT' });

const CLEAN_TEXT =
  'A sturdy Life party that keeps the team alive through story realms while the healer shields everyone.';
const CLEAN_STRATEGY =
  'Open with the Cleric shield buffs, keep the party topped up, and let the fused attackers grind down each boss.';

describe('content filter normalization', () => {
  it('NFKC-normalizes, strips zero-width/control chars, collapses whitespace and lowercases', () => {
    const raw = '  Ｆｕｌｌ\u200bwidth\u0007 \n\t TEXT  ';
    expect(normalizePlainText(raw)).toBe('fullwidth text');
    expect(normalizeLexicalText('  Hello,   WORLD!! ')).toBe('hello world');
  });

  it('folds homoglyphs and common leet substitutions for lexical matching', () => {
    expect(normalizeLexicalText('m0ckb4dword')).toBe('mockbadword');
    expect(normalizeLexicalText('a55')).toBe('ass');
    // Cyrillic lookalikes map onto Latin letters.
    expect(normalizeLexicalText('mосkbаdword')).toBe('mockbadword');
    expect(normalizeLexicalText('m\u043Eckb\u0430dword')).toContain('mockbadword');
    expect(normalizeLexicalText('z\u043Erptest')).toBe('zorptest');
  });

  it('does not fold pure numeric tokens into letters', () => {
    expect(normalizeLexicalText('455 damage')).toBe('455 damage');
    expect(normalizeLexicalText('8008 HP')).toBe('8008 hp');
    expect(normalizeLexicalText('7175')).toBe('7175');
    expect(normalizeLexicalText('1337')).toBe('1337');
  });

  it('parses the bundled lexicon asset with source/license metadata', () => {
    expect(DEFAULT_LEXICON.size).toBeGreaterThan(1000);
    expect(DEFAULT_LEXICON.source).toContain('LDNOOBW');
    expect(DEFAULT_LEXICON.license).toBe('CC-BY-4.0');
    expect(Array.isArray(lexiconAsset.entries)).toBe(true);
    expect(lexiconAsset.languages.length).toBeGreaterThan(10);
  });
});

describe('lexicon matching (synthetic entries only)', () => {
  it('matches words, obfuscated characters, repeated characters and phrases without echoing terms', () => {
    expect(containsLexiconTerm('this has mockbadword inside', mockLexicon)).toBe(true);
    expect(containsLexiconTerm('this has m0ckb4dword inside', mockLexicon)).toBe(true);
    expect(containsLexiconTerm('this has mосkbаdword inside', mockLexicon)).toBe(true);
    expect(containsLexiconTerm('this has mockbadwoooord inside', mockLexicon)).toBe(true);
    expect(containsLexiconTerm('this has florp   zing inside', mockLexicon)).toBe(true);
    expect(containsLexiconTerm('zorptest, really', mockLexicon)).toBe(true);
    expect(containsLexiconTerm('clean text about shields and healers', mockLexicon)).toBe(false);

    const result = filterContent(
      [{ name: 'summary', text: 'Please avoid m0ckb4dword and zorptest here.' }],
      { lexicon: mockLexicon },
    );
    expect(result.verdict).toBe('reject');
    expect(result.reject).toBe(true);
    expect(result.reasonCodes).toContain('lexicon_match');
    const serialized = JSON.stringify(result);
    for (const term of MOCK_TERMS) {
      expect(serialized.toLowerCase()).not.toContain(term);
      expect(serialized.toLowerCase()).not.toContain(term.replace(/ /g, ''));
    }
  });

  it('supports CJK/Thai-like substrings without spaces via the lexicon asset structure', () => {
    const lexicon = buildLexicon(['合成测试词']);
    expect(containsLexiconTerm('这里包含合成测试词的内容', lexicon)).toBe(true);
    expect(containsLexiconTerm('这里完全是正常内容', lexicon)).toBe(false);
  });

  it('does not match inside benign Latin words (word-boundary matching)', () => {
    const lexicon = buildLexicon(['ass']);
    expect(containsLexiconTerm('classic assistant pass', lexicon)).toBe(false);
    expect(containsLexiconTerm('what an ass move', lexicon)).toBe(true);
  });

  it('keeps letter-containing leet tokens matching while ignoring pure numeric collisions', () => {
    const lexicon = buildLexicon(['test', 'ass']);
    // "7357" previously folded to "test"; "t357" still contains a letter and matches.
    expect(containsLexiconTerm('7357', lexicon)).toBe(false);
    expect(containsLexiconTerm('t357', lexicon)).toBe(true);
    expect(containsLexiconTerm('a55', lexicon)).toBe(true);
    expect(containsLexiconTerm('455', lexicon)).toBe(false);

    const numeric = filterContent(
      'Tank takes 455 damage, has 8008 HP, and reaches 7175 speed; 1337 also fine.',
    );
    expect(numeric.reasonCodes).not.toContain('lexicon_match');
    expect(numeric.reject).toBe(false);
    expect(filterContent('455 damage').reasonCodes).not.toContain('lexicon_match');
    expect(filterContent('8008 HP').reasonCodes).not.toContain('lexicon_match');
    expect(filterContent('7175').reasonCodes).not.toContain('lexicon_match');
  });
});

describe('heuristic checks', () => {
  it('returns clean for normal build text', () => {
    const result = filterContent(
      [
        { name: 'title', text: 'Cleric Angel Wall', maxLength: 70 },
        { name: 'summary', text: CLEAN_TEXT, maxLength: 160 },
        { name: 'strategy', text: CLEAN_STRATEGY, maxLength: 4000 },
      ],
      { lexicon: mockLexicon },
    );
    expect(result.verdict).toBe('clean');
    expect(result.reject).toBe(false);
    expect(result.held).toBe(false);
    expect(result.reasonCodes).toEqual([]);
  });

  it('holds suspicious submissions with one to four links and rejects excessive links', () => {
    const oneLink = filterContent(
      [{ name: 'strategy', text: `${CLEAN_STRATEGY} See https://example.com/guide for details.` }],
      { lexicon: mockLexicon },
    );
    expect(oneLink.verdict).toBe('suspicious');
    expect(oneLink.held).toBe(true);
    expect(oneLink.reasonCodes).toEqual(['links_present']);
    expect(oneLink.stats.links).toBe(1);

    const manyLinks = filterContent(
      [
        {
          name: 'strategy',
          text:
            `${CLEAN_STRATEGY} Check https://one.example.com https://two.example.com https://three.example.com ` +
            'https://four.example.com https://five.example.com and six.example.org',
        },
      ],
      { lexicon: mockLexicon },
    );
    expect(manyLinks.verdict).toBe('reject');
    expect(manyLinks.reject).toBe(true);
    expect(manyLinks.reasonCodes).toContain('excessive_links');
    expect(manyLinks.stats.links).toBeGreaterThanOrEqual(5);
  });

  it('flags excessive caps, excessive emoji and repeated characters as suspicious', () => {
    const caps = filterContent('THIS IS AN EXTREMELY LOUD BUILD TITLE THAT SHOUTS', { lexicon: mockLexicon });
    expect(caps.verdict).toBe('suspicious');
    expect(caps.reasonCodes).toContain('excessive_caps');

    const emoji = filterContent('Great team 😀😀😀😀😀😀😀', { lexicon: mockLexicon });
    expect(emoji.verdict).toBe('suspicious');
    expect(emoji.reasonCodes).toContain('excessive_emoji');

    const repeated = filterContent('sooooooo good aaaaaa', { lexicon: mockLexicon });
    expect(repeated.verdict).toBe('suspicious');
    expect(repeated.reasonCodes).toContain('repeated_characters');
  });

  it('holds a single contact handle and rejects combined contact spam', () => {
    const oneEmail = filterContent('Contact me at player@example.com for more info.', { lexicon: mockLexicon });
    expect(oneEmail.verdict).toBe('suspicious');
    expect(oneEmail.reasonCodes).toContain('contact_info');
    expect(oneEmail.stats.emails).toBe(1);

    const handle = filterContent('Follow @someplayer on the socials for updates.', { lexicon: mockLexicon });
    expect(handle.verdict).toBe('suspicious');
    expect(handle.stats.socialHandles).toBeGreaterThanOrEqual(1);

    const phone = filterContent('Call +1 (555) 123-4567 any time for questions.', { lexicon: mockLexicon });
    expect(phone.verdict).toBe('suspicious');
    expect(phone.stats.phones).toBe(1);

    const spam = filterContent('Email a@example.com or call +1 (555) 123-4567, also @someplayer.', {
      lexicon: mockLexicon,
    });
    expect(spam.verdict).toBe('reject');
    expect(spam.reasonCodes).toContain('contact_spam');
  });

  it('does not treat numeric ranges/triples as phone numbers but still detects real phones', () => {
    const ranges = filterContent(
      'Boss HP tiers: 100-200-300 and 500-1000-2000, plus 1000-2000-3000 and 200-300-400.',
      { lexicon: mockLexicon },
    );
    expect(ranges.stats.phones).toBe(0);
    expect(ranges.verdict).toBe('clean');
    expect(ranges.reasonCodes).not.toContain('contact_info');
    expect(ranges.reasonCodes).not.toContain('contact_spam');

    for (const text of [
      'Call +1 (555) 123-4567 any time for questions.',
      'Call 555-123-4567 any time for questions.',
      'Call 5551234567 any time for questions.',
      'Call (555) 123-4567 any time for questions.',
      'Call 1-555-123-4567 any time for questions.',
    ]) {
      const phone = filterContent(text, { lexicon: mockLexicon });
      expect(phone.stats.phones).toBe(1);
      expect(phone.verdict).toBe('suspicious');
      expect(phone.reasonCodes).toContain('contact_info');
    }

    const twoPhones = filterContent('Call 555-123-4567 or 555-987-6543 for questions.', {
      lexicon: mockLexicon,
    });
    expect(twoPhones.stats.phones).toBe(2);
    expect(twoPhones.verdict).toBe('suspicious');
    expect(twoPhones.reasonCodes).not.toContain('contact_spam');

    const threePhones = filterContent(
      'Call 555-123-4567, 555-987-6543, or 555-111-2222 for questions.',
      { lexicon: mockLexicon },
    );
    expect(threePhones.stats.phones).toBe(3);
    expect(threePhones.verdict).toBe('reject');
    expect(threePhones.reasonCodes).toContain('contact_spam');
  });

  it('flags fields longer than their configured limit', () => {
    const result = filterContent([{ name: 'title', text: 'x'.repeat(80), maxLength: 70 }], {
      lexicon: mockLexicon,
    });
    expect(result.verdict).toBe('suspicious');
    expect(result.reasonCodes).toContain('length_limit');
  });
});

describe('collectSubmissionFilterFields', () => {
  it('collects title, credit, summary, strategy, commentary, notes, tags and warnings', () => {
    const fields = collectSubmissionFilterFields(
      {
        title: 'Title',
        credit: 'Credit',
        era: 'story',
        summary: 'Summary',
        strategy: 'Strategy',
        turnOrder: 'Turn order',
        macros: 'Macros',
        statPriorities: 'Stat priorities',
        weakness: 'Weakness',
        tags: ['tanky', 'budget'],
        contentWarnings: ['Warning one'],
      },
      {
        name: 'Build name',
        notes: 'Build notes',
        party: [{ notes: 'Slot notes', nether: { note: 'Nether note' } }],
      },
    );
    const names = fields.map((field) => field.name);
    for (const expected of [
      'title',
      'credit',
      'era',
      'summary',
      'strategy',
      'turnOrder',
      'macros',
      'statPriorities',
      'weakness',
      'tags[0]',
      'tags[1]',
      'contentWarnings[0]',
      'build.name',
      'build.notes',
      'build.party[0].notes',
      'build.party[0].nether.note',
    ]) {
      expect(names).toContain(expected);
    }
    const result = filterContent(fields, { lexicon: mockLexicon });
    expect(result.verdict).toBe('clean');
  });

  it('detects a synthetic term hidden in optional commentary or tags', () => {
    const fields = collectSubmissionFilterFields({
      title: 'Good title',
      credit: 'Good credit',
      era: 'story',
      summary: CLEAN_TEXT,
      strategy: CLEAN_STRATEGY,
      macros: 'use zorptest macro',
      tags: ['tanky'],
    });
    const result = filterContent(fields, { lexicon: mockLexicon });
    expect(result.verdict).toBe('reject');
    expect(result.reasonCodes).toEqual(['lexicon_match']);
  });
});
