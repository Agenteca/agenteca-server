import { describe, expect, it } from 'vitest';
import {
  isPartial,
  keeper,
  matchDoc,
  normalize,
  parseQuery,
  readyDoc,
  type SearchDoc,
} from '../src/search.js';

const docs: SearchDoc[] = [
  { name: 'code-review', tags: ['code-review'], text: 'Automated code review for pull requests.' },
  { name: 'sql-code-review', tags: ['data', 'code-review'], text: 'Review of SQL code.' },
  { name: 'xlsx', tags: ['data'], text: 'Create and analyse spreadsheets with formulas and charts.' },
  { name: 'legal', tags: ['business'], text: 'Speed up contract review and NDA triage.' },
  {
    name: 'convert-pdf-to-md',
    tags: ['documents'],
    text: 'Converts a PDF to Markdown to summarize a contract or a report.',
  },
  { name: 'canvas-design', tags: ['design'], text: 'Create visual art in PNG and PDF: posters, pictures.' },
  { name: 'security-threat-model', tags: ['security'], text: 'Models the threats to a repository.' },
  { name: 'human-resources', tags: ['business'], text: 'Recruiting, onboarding and performance reviews.' },
  {
    name: 'customer-support',
    tags: ['business'],
    text: 'Triages tickets and drafts replies.',
    examples: ['Réponds à ce client mécontent.'],
  },
  { name: 'prisma-client-api', tags: ['data'], text: 'Reference of the Prisma Client API.' },
  { name: 'marketing', tags: ['marketing'], text: 'Campaigns and content.', parts: ['seo-audit'] },
  { name: 'docx', titles: ['Créer des documents Word'], tags: ['documents'], text: 'Reports and letters.' },
];
const run = (q: string) => {
  const query = parseQuery(q);
  const all = docs
    .map((d) => ({ name: d.name, m: matchDoc(readyDoc(d), query) }))
    .filter((x) => x.m.matched > 0);
  const matches = all.map((x) => x.m);
  const keep = keeper(matches, query);
  return {
    names: all
      .filter((x) => keep(x.m))
      .sort((a, b) => b.m.score - a.m.score)
      .map((x) => x.name),
    partial: isPartial(matches, query),
  };
};
const search = (q: string) => run(q).names;
const terms = (q: string) => parseQuery(q).terms.map((t) => t.word);

describe('reading a request', () => {
  it('compares words without accents nor punctuation', () => {
    expect(normalize('Préparer « un » TABLEAU !')).toBe('preparer un tableau');
  });

  it('drops small words and generic verbs, and gives each word its synonyms', () => {
    const query = parseQuery('relire mon code');
    expect(query.terms.map((t) => t.word)).toEqual(['relire', 'code']);
    expect(query.terms[0]!.synonyms).toContain('review');
    expect(terms('préparer un tableau')).toEqual(['tableau']);
    // Generic words are searched when the request has nothing else, small words as a last resort.
    expect(terms('créer une compétence')).toEqual(['creer', 'competence']);
    expect(terms('the')).toEqual(['the']);
  });

  it('reads set phrases as one word', () => {
    expect(terms('écrire pour les réseaux sociaux')).toEqual(['reseaux sociaux', 'ecrire']);
    expect(parseQuery('un compte rendu').terms[0]!.synonyms).toContain('transcribe');
    expect(terms('écrire un e-mail')).toEqual(['e mail', 'ecrire']);
  });

  it('splits a Chinese request into the words it knows', () => {
    const query = parseQuery('审查代码');
    expect(query.terms).toHaveLength(2);
    expect(query.terms.flatMap((t) => t.synonyms)).toEqual(expect.arrayContaining(['review', 'code']));
    expect(terms('帮我制作演示文稿')).toEqual(['演示文稿']);
  });
});

describe('search by need', () => {
  it('finds the package that does what is asked, first', () => {
    expect(search('relire mon code')[0]).toBe('code-review');
    expect(search('préparer un tableau')[0]).toBe('xlsx');
    expect(search('relire un contrat')[0]).toBe('legal');
    expect(search('créer une maquette')[0]).toBe('canvas-design');
    expect(search('审查代码')[0]).toBe('code-review');
    expect(search('pdf')[0]).toBe('convert-pdf-to-md');
    expect(search('absent')).toEqual([]);
  });

  it('compares whole words: a synonym is never found inside another word', () => {
    // "hr", which stands for recruiting, is in "threat".
    expect(search('recruter')).toEqual(['human-resources']);
    expect(search('threat')).toEqual(['security-threat-model']);
    // The beginning of a word of the name is enough, as typed.
    expect(search('secur')).toEqual(['security-threat-model']);
  });

  it('leaves out what matches one word only when some packages do all of it', () => {
    expect(search('répondre à un client')).toEqual(['customer-support']);
    expect(search('client')).toContain('prisma-client-api');
  });

  it('searches the clear names and what a package contains', () => {
    expect(search('word')[0]).toBe('docx');
    expect(search('référencement')).toEqual(['marketing']);
  });

  it('puts the package of that very name first', () => {
    expect(search('sql-code-review')[0]).toBe('sql-code-review');
    expect(search('code-review')[0]).toBe('code-review');
  });

  it('says when nothing does the whole of what is asked', () => {
    expect(run('traduire un document')).toMatchObject({ partial: true });
    expect(run('traduire un document').names[0]).toBe('docx');
    expect(run('recette de cuisine')).toEqual({ names: [], partial: true });
    expect(run('relire un contrat').partial).toBe(false);
  });
});
