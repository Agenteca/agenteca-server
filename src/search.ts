// Search by need: "relire mon code", "préparer un tableau", "summarize a contract". The words of a
// request are compared without accents, small words dropped, each word also standing for its
// synonyms in the five languages of the site; a package is found when it matches at least half of
// the words, and ranked by where they match and how many do.

/** Lower case, without accents, punctuation turned into spaces. Chinese and Hindi letters are kept. */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\u0900-\u097f]+/gu, ' ')
    .trim();
}

// Words that say nothing about the need, in French, English and Spanish (normalized).
const STOP = new Set(
  (
    'creer faire preparer generer gerer utiliser obtenir mettre create make prepare generate get use crear preparar generar usar ' +
    'le la les l un une des de du d et ou a au aux en pour par sur dans avec sans mon ma mes ton ta tes son sa ses ' +
    'notre nos votre vos leur leurs ce cet cette ces qui que quoi quel quelle je j tu il elle on nous vous ils elles ' +
    'me m te t se s y est sont etre fais faire fait veux voudrais peux pouvoir comment moi aide aider besoin ' +
    'the a an of to for in on at with without my your our their his her its this that these those is are be do does ' +
    'i we you it and or how can want need help me please some any from into by ' +
    'el la los las un una unos unas de del al y o en con sin por para mi mis tu tus su sus nuestro nuestra que es ' +
    'son ser hacer quiero puedo como ayuda necesito lo le les se'
  ).split(' '),
);

// Each group is one need: a word of the request stands for all the words of its group.
const GROUPS: string[][] = [
  [
    'relire',
    'relecture',
    'revue',
    'review',
    'reviewer',
    'revisar',
    'revision',
    'verifier',
    'check',
    'critique',
    '审查',
    '审核',
    'समीक्षा',
  ],
  [
    'code',
    'codigo',
    'programme',
    'programmation',
    'programming',
    'developpement',
    'development',
    'developer',
    'developpeur',
    '代码',
    'कोड',
  ],
  [
    'tableau',
    'tableaux',
    'tableur',
    'spreadsheet',
    'excel',
    'xlsx',
    'hoja',
    'calcul',
    'calculo',
    'csv',
    '表格',
    '电子表格',
    'स्प्रेडशीट',
  ],
  ['word', 'docx', 'document', 'documents', 'documento', '文档', 'दस्तावेज़'],
  ['presentation', 'diaporama', 'slides', 'slide', 'pptx', 'powerpoint', 'presentacion', '演示', 'प्रस्तुति'],
  [
    'contrat',
    'contrats',
    'contract',
    'contracts',
    'contrato',
    'juridique',
    'legal',
    'clause',
    'clausula',
    'nda',
    'conformite',
    'compliance',
    '合同',
    '法务',
    'अनुबंध',
  ],
  [
    'resumer',
    'resume',
    'synthese',
    'summarize',
    'summary',
    'summarise',
    'resumir',
    'resumen',
    '总结',
    '摘要',
    'सारांश',
  ],
  ['test', 'tests', 'tester', 'testing', 'prueba', 'pruebas', 'qa', '测试', 'परीक्षण'],
  ['design', 'maquette', 'mockup', 'interface', 'ui', 'diseno', '设计', 'डिज़ाइन'],
  [
    'marketing',
    'campagne',
    'campaign',
    'campana',
    'newsletter',
    'linkedin',
    'publicite',
    'advertising',
    '营销',
    'मार्केटिंग',
  ],
  [
    'rh',
    'recrutement',
    'recruitment',
    'recruiting',
    'onboarding',
    'embauche',
    'hiring',
    'rrhh',
    'people',
    '招聘',
    'भर्ती',
  ],
  ['donnees', 'data', 'datos', 'analyse', 'analysis', 'analyze', 'sql', 'dashboard', '数据', 'डेटा'],
  ['navigateur', 'browser', 'navegador', 'web', 'scraping', 'site', '浏览器', 'ब्राउज़र'],
  ['finance', 'comptabilite', 'accounting', 'facture', 'invoice', 'contabilidad', 'budget', '财务', 'वित्त'],
  ['support', 'client', 'clients', 'customer', 'customers', 'ticket', 'tickets', '客服', 'सहायता'],
  ['rediger', 'ecrire', 'redaction', 'write', 'writing', 'escribir', 'article', 'blog', '写作', 'लेखन'],
  ['traduire', 'traduction', 'translate', 'translation', 'traducir', '翻译', 'अनुवाद'],
  ['image', 'images', 'illustration', 'dessin', 'art', 'poster', 'affiche', 'imagen', '图片', 'चित्र'],
  ['git', 'github', 'pull', 'commit', 'merge', 'fusion', 'fusionner', 'branche', 'branch', '拉取请求'],
  ['securite', 'security', 'seguridad', 'vulnerabilite', 'vulnerability', 'audit', '安全', 'सुरक्षा'],
  ['documentation', 'doc', 'docs', 'readme', 'guide'],
  ['planifier', 'plan', 'planning', 'roadmap', 'specification', 'spec', 'prd', '规划'],
  ['pdf', 'pdfs'],
  ['email', 'mail', 'mails', 'courriel', 'correo', 'gmail', '邮件', 'ईमेल'],
  ['agent', 'agents', 'subagent', 'assistant'],
];
const GROUP_OF = new Map<string, string[]>();
for (const group of GROUPS) {
  const forms = group.map(normalize);
  for (const word of forms) GROUP_OF.set(word, forms);
}

/**
 * The words of a request, each with the forms that stand for it: itself, its synonyms, and for a
 * long word its stem ("résumer" also finds "résumé"). Small words are dropped, unless the request
 * has nothing else.
 */
const CJK = /[\u3400-\u9fff]/;
const CJK_WORDS = [...GROUP_OF.keys()].filter((w) => CJK.test(w)).sort((a, b) => b.length - a.length);

/** Chinese is written without spaces: the known words found in a run of characters become words of their own. */
function splitCjk(word: string): string[] {
  if (!CJK.test(word)) return [word];
  const found: string[] = [];
  let rest = word;
  for (const w of CJK_WORDS) {
    if (rest.includes(w)) {
      found.push(w);
      rest = rest.split(w).join(' ');
    }
  }
  const left = rest.split(' ').filter((x) => x.trim().length > 0);
  return [...found, ...left];
}

export function queryTerms(q: string): string[][] {
  const words = normalize(q).split(' ').filter(Boolean).flatMap(splitCjk);
  const kept = words.filter((w) => !STOP.has(w));
  return (kept.length > 0 ? kept : words).map((w) => {
    const forms = new Set([w, ...(GROUP_OF.get(w) ?? [])]);
    if (/^[a-z]{7,}$/.test(w)) forms.add(w.slice(0, -2));
    return [...forms];
  });
}

export interface SearchDoc {
  name: string;
  tags: string[];
  /** Descriptions in every language, examples of requests, source. */
  text: string;
}

export interface Match {
  /** Words of the request found. */
  matched: number;
  score: number;
}

/**
 * Where the words of the request appear in a package: in its name (a whole word of it counts most),
 * its tags, then its texts. The word itself counts more than a synonym or a stem, and each word of
 * the request found adds to the score, so that a package matching more of the need comes first.
 */
export function matchDoc(doc: SearchDoc, terms: string[][]): Match {
  const name = normalize(doc.name);
  const nameWords = name.split(' ');
  const tags = doc.tags.map(normalize);
  const text = normalize(doc.text);
  let matched = 0;
  let score = 0;
  for (const forms of terms) {
    let best = 0;
    forms.forEach((f, i) => {
      const weight = i === 0 ? 1 : 0.6;
      let w = 0;
      if (name === f) w = 150;
      else if (nameWords.includes(f)) w = 100;
      else if (name.includes(f)) w = 40;
      else if (tags.includes(f)) w = 30;
      else if (text.includes(f)) w = 10;
      best = Math.max(best, w * weight);
    });
    if (best > 0) {
      matched += 1;
      score += best + 25;
    }
  }
  return { matched, score };
}

/** Found when at least half of the words of the request match. */
export function isFound(m: Match, terms: string[][]): boolean {
  return m.matched > 0 && m.matched >= Math.ceil(terms.length / 2);
}
