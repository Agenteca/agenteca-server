import { describe, expect, it } from 'vitest';
import { isFound, matchDoc, normalize, queryTerms } from '../src/search.js';

const docs = [
  { name: 'code-review', tags: ['development'], text: 'Automated code review for pull requests.' },
  { name: 'xlsx', tags: ['data'], text: 'Create and analyse spreadsheets with formulas and charts.' },
  { name: 'legal', tags: ['business'], text: 'Speed up contract review and NDA triage.' },
  {
    name: 'convert-pdf-to-md',
    tags: ['documents'],
    text: 'Converts a PDF to Markdown to summarize a contract or a report.',
  },
  { name: 'canvas-design', tags: ['design'], text: 'Create visual art in PNG and PDF.' },
];
const search = (q: string) => {
  const terms = queryTerms(q);
  return docs
    .map((d) => ({ name: d.name, m: matchDoc(d, terms) }))
    .filter((x) => isFound(x.m, terms))
    .sort((a, b) => b.m.score - a.m.score)
    .map((x) => x.name);
};

describe('search by need', () => {
  it('compares words without accents nor punctuation', () => {
    expect(normalize('Préparer « un » TABLEAU !')).toBe('preparer un tableau');
  });

  it('drops small words and generic verbs, and gives each word its synonyms', () => {
    const terms = queryTerms('relire mon code');
    expect(terms).toHaveLength(2);
    expect(terms[0]).toContain('review');
    expect(terms[1]).toContain('code');
    expect(queryTerms('préparer un tableau')).toHaveLength(1);
    // A request made only of small words is still searched.
    expect(queryTerms('the')).toEqual([['the']]);
  });

  it('splits a Chinese request into the words it knows', () => {
    const terms = queryTerms('审查代码');
    expect(terms).toHaveLength(2);
    expect(terms.flat()).toContain('review');
    expect(terms.flat()).toContain('code');
  });

  it('finds the package that does what is asked, first', () => {
    expect(search('relire mon code')[0]).toBe('code-review');
    expect(search('préparer un tableau')[0]).toBe('xlsx');
    expect(search('résumer un contrat')[0]).toBe('legal');
    expect(search('créer une maquette')[0]).toBe('canvas-design');
    expect(search('审查代码')[0]).toBe('code-review');
    expect(search('pdf')[0]).toBe('convert-pdf-to-md');
    expect(search('absent')).toEqual([]);
  });
});
