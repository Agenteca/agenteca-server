import { describe, expect, it } from 'vitest';
import {
  correct,
  isPartial,
  keeper,
  matchAll,
  normalize,
  parseQuery,
  readyDoc,
  type SearchDoc,
  SearchIndex,
  singular,
  weigh,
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
const index = new SearchIndex(docs.map(readyDoc));
const run = (q: string) => {
  const query = parseQuery(q);
  const all = matchAll(index, query)
    .map((m, i) => ({ name: docs[i]!.name, m }))
    .filter((x) => x.m.matched > 0);
  const matches = all.map((x) => x.m);
  weigh(matches, query, docs.length);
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
    // A Latin word among the Chinese ones is a word too.
    expect(terms('做一个PPT')).toEqual(['ppt']);
    // Nothing known: two characters by two.
    expect(terms('市场调研')).toEqual(['市场', '调研']);
  });

  it('tells a CV from a summary', () => {
    expect(terms('my resume')).toEqual(['cv']);
    expect(terms('resume')).toEqual(['cv']);
    expect(terms('résumé')).toEqual(['resume']);
    expect(terms('resume este documento')).toEqual(['resume', 'documento']);
  });

  it('reads two needs that make a third as that one', () => {
    for (const q of ['rapport de réunion', 'meeting notes', 'बैठक का सारांश'])
      expect(terms(q)).toEqual([q === 'meeting notes' ? 'meeting notes' : 'compte rendu']);
  });

  it('counts a verb that goes with any subject for less than the subject', () => {
    const query = parseQuery('write a contract');
    expect(query.terms.map((t) => [t.word, t.minor === true])).toEqual([
      ['write', true],
      ['contract', false],
    ]);
    // Alone, the verb is the subject.
    expect(parseQuery('écrire').terms[0]!.minor).toBeUndefined();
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

  it('puts what is made for one product after what is made for everybody, unless it is named', () => {
    const titles = (product: string, others: string[]) => others.map((t) => t.replace('X', product));
    const bill = readyDoc({
      name: 'azure-cost',
      titles: titles('Azure', ['Lower your X invoice', 'Réduire sa facture X', '降低X发票']),
      tags: [],
      text: '',
    });
    const invoices = readyDoc({
      name: 'billing-kit',
      titles: ['Make a quote or an invoice', 'Produire un devis ou une facture', '生成报价单和发票'],
      tags: [],
      text: '',
    });
    expect(bill.products).toEqual(['azure']);
    expect(invoices.products).toEqual([]);
    const score = (doc: typeof bill, q: string) => matchAll(new SearchIndex([doc]), parseQuery(q))[0]!.score;
    expect(score(invoices, 'faire une facture')).toBeGreaterThan(score(bill, 'faire une facture'));
    expect(score(bill, 'facture azure')).toBeGreaterThan(score(invoices, 'facture azure'));
  });

  it('gives more weight to the words that few packages have', () => {
    const query = parseQuery('code spreadsheets');
    const matches = matchAll(index, query);
    const [code, sheets] = [matches[0]!, matches[2]!];
    const before = sheets.score / code.score;
    weigh(matches, query, docs.length);
    expect(sheets.score / code.score).toBeGreaterThan(before);
  });

  it('says when nothing does the whole of what is asked', () => {
    expect(run('traduire un document')).toMatchObject({ partial: true });
    expect(run('traduire un document').names[0]).toBe('docx');
    expect(run('recette de cuisine')).toEqual({ names: [], partial: true });
    expect(run('relire un contrat').partial).toBe(false);
  });
});

describe('the needs of everyday life', () => {
  const daily: SearchDoc[] = [
    { name: 'resume-writer', titles: ['Write or improve your CV'], tags: [], text: '' },
    { name: 'meal-planner', titles: ['Plan meals and the shopping list'], tags: [], text: '' },
    { name: 'trip-planning', titles: ['Plan a trip day by day'], tags: [], text: '' },
    {
      name: 'copy-editor',
      titles: ['Correct a text without changing its voice'],
      tags: [],
      text: 'Spelling.',
    },
    { name: 'gift-advisor', titles: ['Find a gift idea'], tags: [], text: '' },
    { name: 'budget-planner', titles: ['Make a household budget'], tags: [], text: '' },
    { name: 'suspicious-message', titles: ['Check whether a message is a scam'], tags: [], text: '' },
    { name: 'complaint-letter', titles: ['Write a complaint letter'], tags: [], text: '' },
    { name: 'card-dispute', titles: ['Dispute a charge on your card'], tags: [], text: '' },
    { name: 'flashcards', titles: ['Make flashcards from your notes'], tags: [], text: '' },
    { name: 'second-hand', titles: ['Sell something second-hand'], tags: [], text: '' },
    { name: 'bedtime-story', titles: ['Tell a bedtime story'], tags: [], text: 'For your child.' },
    { name: 'kind-note', titles: ['Write a card'], tags: [], text: 'A birthday, condolences, a poem.' },
    { name: 'balcony', titles: ['Plan a garden or a balcony'], tags: [], text: '' },
    {
      name: 'household-bill',
      titles: ['Understand a bill'],
      tags: [],
      text: 'Electricity bill, water bill.',
    },
    { name: 'family-history', titles: ['Write your family history'], tags: [], text: '' },
    { name: 'house-move', titles: ['Plan a house move'], tags: [], text: '' },
    { name: 'runway-api', titles: ['Make videos'], tags: ['video'], text: 'Recipes for the API.' },
    { name: 'legal', titles: ['Read contracts'], tags: [], text: 'Proposes changes to a text.' },
  ];
  const ready = new SearchIndex(daily.map(readyDoc));
  const first = (q: string) => {
    const all = matchAll(ready, parseQuery(q)).map((m, i) => ({ name: daily[i]!.name, score: m.score }));
    return all.filter((x) => x.score > 0).sort((a, b) => b.score - a.score)[0]?.name;
  };
  it.each([
    ['बायोडाटा', 'resume-writer'],
    ['recettes', 'meal-planner'],
    ['menus de la semaine', 'meal-planner'],
    ['食谱', 'meal-planner'],
    ['travel', 'trip-planning'],
    ['viaje a roma', 'trip-planning'],
    ['proofread', 'copy-editor'],
    ["fautes d'orthographe", 'copy-editor'],
    ['idée cadeau', 'gift-advisor'],
    ['ahorrar dinero', 'budget-planner'],
    ['phishing email', 'suspicious-message'],
    ['诈骗', 'suspicious-message'],
    ['réclamation', 'complaint-letter'],
    ['chargeback', 'card-dispute'],
    ['fiches de révision', 'flashcards'],
    ['je vends mon canapé', 'second-hand'],
    ['a story for my kids', 'bedtime-story'],
    ['给孩子讲故事', 'bedtime-story'],
    ['message de condoléances', 'kind-note'],
    ['ma plante est malade', 'balcony'],
    ['factura de la luz', 'household-bill'],
    ['souvenirs de ma grand-mère', 'family-history'],
    ['me mudo en marzo', 'house-move'],
    ['搬家', 'house-move'],
    ['a present for my mother', 'gift-advisor'],
    ['dinner with leftovers from the fridge', 'meal-planner'],
    ['une histoire pour ma fille', 'bedtime-story'],
    ['cut down my monthly expenses', 'budget-planner'],
  ])('%s: %s', (q, name) => expect(first(q)).toBe(name));

  it('counts the words that go with any subject for little', () => {
    expect(first('easy dinner ideas for tonight')).toBe('meal-planner');
    expect(
      parseQuery('easy dinner ideas')
        .terms.filter((t) => !t.minor)
        .map((t) => t.word),
    ).toEqual(['dinner']);
  });
});

describe('the index of the words', () => {
  const worth = (q: string, doc: Partial<SearchDoc>) =>
    matchAll(new SearchIndex([readyDoc({ name: 'x', tags: [], text: '', ...doc })]), parseQuery(q))[0]!
      .matched;
  it('finds a word, its plural, its beginning, and a set phrase', () => {
    expect(worth('zebra', { text: 'Two zebras.' })).toBe(1);
    expect(worth('zebra', { text: 'A zebrafish.' })).toBe(1);
    expect(worth('zebra', { text: 'A subzebra.' })).toBe(0);
    expect(worth('zeb', { text: 'A zebra.' })).toBe(0);
    expect(worth('zeb', { name: 'my-zebra' })).toBe(1);
    expect(worth('ebra', { name: 'my-zebra' })).toBe(0);
    expect(worth('zebra', { name: 'myzebra' })).toBe(1);
    expect(worth('réseaux sociaux', { text: 'For social media.' })).toBe(1);
    expect(worth('compte rendu', { text: 'Rendu des images de chaque compte.' })).toBe(0);
  });

  it('finds Chinese inside the words, one character or several', () => {
    expect(worth('市', { text: '在市场上' })).toBe(1);
    expect(worth('市场', { text: '在市场上' })).toBe(1);
    expect(worth('市场', { text: '城市的广场' })).toBe(0);
  });

  it('finds the singular of a word asked in the plural, but no word cut by mistake', () => {
    expect(['prompts', 'stories', 'recettes', 'css', 'bonus', 'analysis', 'aws'].map(singular)).toEqual([
      'prompt',
      'story',
      'recette',
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(search('contracts')).toContain('legal');
  });

  it('answers the longest request in a moment', () => {
    const many = new SearchIndex(
      Array.from({ length: 400 }, (_, n) =>
        readyDoc({
          name: `package-${n}`,
          tags: ['data'],
          text: `Reviews contract ${n} in detail. `.repeat(20),
        }),
      ),
    );
    const long = 'review contract data design report image video email test code '.repeat(4).slice(0, 200);
    const start = performance.now();
    for (let n = 0; n < 20; n++) matchAll(many, parseQuery(correct(`${long} abcdefg${n}`, many) ?? long));
    // About 2 ms each; reading every text took fifty times longer.
    expect((performance.now() - start) / 20).toBeLessThan(40);
  });
});

describe('typing mistakes', () => {
  it('corrects a word that no package has into the closest known one', () => {
    expect(correct('powerpint', index)).toBe('powerpoint');
    expect(correct('relire un contart', index)).toBe('relire un contrat');
    expect(correct('vidoe', index)).toBe('video');
    expect(correct('exel', index)).toBe('excel');
  });

  it('leaves alone the words it knows, those of the catalog and those close to nothing', () => {
    for (const q of [
      'powerpoint',
      'relire un contrat',
      'prisma',
      'triages',
      'angular',
      'wordpress',
      'c#',
      '发票',
    ])
      expect(correct(q, index)).toBeUndefined();
    // Another word, not a mistake: "write".
    expect(correct('wrike', index)).toBeUndefined();
  });
});
