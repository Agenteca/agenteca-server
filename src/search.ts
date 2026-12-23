// Search by need: "relire mon code", "préparer un tableau", "summarize a contract". A request is cut
// into words and set phrases, compared without accents; small words are dropped, and each word also
// stands for its synonyms in the five languages of the site. Words are compared with whole words,
// never inside them ("hr" is not in "threat"). A package is ranked by where the request is found
// (its name, its titles, its tags, what it contains, its texts) and by how much of it is.

/** Lower case, without accents, punctuation turned into spaces. Chinese and Hindi letters are kept. */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\u0900-\u097f]+/gu, ' ')
    .trim();
}

const words = (text: string): string[] => normalize(text).split(' ').filter(Boolean);

// Articles, pronouns and other small words, in French, English, Spanish and Hindi: never searched.
const SMALL = new Set(
  words(
    'le la les l un une des de du d et ou a au aux en pour par sur dans avec sans mon ma mes ton ta tes son sa ses ' +
      'notre nos votre vos leur leurs ce cet cette ces qui que quoi quel quelle je j tu il elle on nous vous ils elles ' +
      'me m te t se s y n ne pas plus est sont etre ai as avoir comment moi si tout tous toute toutes quand ' +
      'the a an of to for in on at with without my your our their his her its this that these those is are be ' +
      'i we you it and or how when what some any from into by all ' +
      'el la los las un una unos unas de del al y o en con sin por para mi mis tu tus su sus nuestro nuestra que es ' +
      'son ser como lo le les se cuando todo todos ' +
      'का के की को में से और एक है हैं मेरे मेरा मेरी अपने अपना अपनी लिए पर यह वह कैसे',
  ),
);
// Words that say little about the need: searched only when the request has nothing else.
const GENERIC = new Set(
  words(
    'creer cree faire fais faire fait preparer prepare generer gerer utiliser obtenir mettre veux voudrais peux pouvoir ameliorer information informations info ' +
      'aide aider besoin trouver chercher avoir nouveau nouvelle bon bonne petit petite automatiser automatiquement ' +
      'create make prepare generate get use manage can do does want need help me please find new good automate automatically improve ' +
      'crear preparar generar usar gestionar hacer quiero puedo ayuda necesito encontrar nuevo nueva automatizar mejorar ' +
      'skill skills extension extensions plugin plugins outil outils tool tools competence competences habilidad habilidades ' +
      'ia ai 技能 扩展 创建 制作 生成 帮我 我想 बनाना बनाएं बनाओ मदद करना करें चाहिए तैयार स्किल',
  ),
);

// Each group is one need: a word or a phrase of the request stands for all those of its group.
// A word may belong to several groups. Written as people write them; compared once normalized.
// prettier-ignore
const GROUPS: string[][] = [
  // Reading and writing
  ['relire', 'relecture', 'revue', 'review', 'reviewer', 'revisar', 'revisión', 'vérifier', 'critique', 'proofread', '审查', '审核', '审阅', 'समीक्षा'],
  ['corriger', 'correction', 'fix', 'proofread', 'corregir', 'réparer', '修改', 'सुधार'],
  ['rédiger', 'rédige', 'écrire', 'rédaction', 'write', 'writing', 'writer', 'draft', 'escribir', 'redactar', 'article', 'blog', 'content', 'contenu', '写作', '撰写', 'लेखन', 'लिखना', 'लिखें'],
  ['répondre', 'réponse', 'réponses', 'reply', 'respond', 'response', 'answer', 'responder', 'respuesta', '回复', 'जवाब', 'उत्तर'],
  ['résumer', 'résumé', 'synthèse', 'synthétiser', 'summarize', 'summary', 'summarise', 'resumir', 'resumen', 'digest', '总结', '摘要', 'सारांश'],
  ['traduire', 'traduction', 'traducteur', 'translate', 'translation', 'translator', 'traducir', 'traducción', '翻译', 'अनुवाद'],
  ['transcrire', 'transcription', 'transcribe', 'transcript', 'dictée', 'speech to text', 'transcribir', 'transcripción', '转录', '转写', 'ट्रांसक्राइब'],
  ['trier', 'tri', 'triage', 'classer', 'ranger', 'sort', 'clasificar', '分类', '整理', 'छाँटना'],
  // Documents
  ['tableau', 'tableaux', 'tableur', 'feuille de calcul', 'spreadsheet', 'spreadsheets', 'excel', 'xlsx', 'hoja de cálculo', 'csv', 'google sheets', '表格', '电子表格', 'स्प्रेडशीट', 'एक्सेल'],
  ['word', 'docx', 'doc', '文档', 'वर्ड'],
  ['document', 'documents', 'documento', 'documentos', '文档', '文件', 'दस्तावेज़'],
  ['courrier', 'lettre', 'letter', 'carta', 'docx', '信函', 'पत्र'],
  ['présentation', 'présentations', 'diaporama', 'slides', 'slide', 'slideshow', 'deck', 'pptx', 'powerpoint', 'presentación', '演示文稿', '演示', '幻灯片', 'प्रस्तुति', 'प्रेज़ेंटेशन'],
  ['pdf', 'pdfs', 'पीडीएफ'],
  ['cv', 'curriculum', 'curriculum vitae', 'lettre de motivation', 'cover letter', 'hiring screener', '简历', 'रिज़्यूमे'],
  ['schéma', 'diagramme', 'organigramme', 'diagram', 'diagrams', 'flowchart', 'drawio', 'diagrama', '图表', '流程图', 'आरेख'],
  ['rapport', 'rapports', 'report', 'reports', 'informe', 'informes', '报告', 'रिपोर्ट'],
  ['documentation', 'docs', 'readme', 'documentación', 'technical writer', 'procédure', 'procédures', '技术文档', 'दस्तावेज़ीकरण'],
  ['base de connaissances', 'knowledge base', 'faq', 'wiki', 'kb', 'base de conocimientos', '知识库', 'ज्ञानकोष'],
  // Work
  ['contrat', 'contrats', 'contract', 'contracts', 'contrato', 'contratos', 'clause', 'cláusula', 'nda', 'accord de confidentialité', '合同', 'अनुबंध'],
  ['juridique', 'juriste', 'avocat', 'droit', 'legal', 'lawyer', 'jurídico', 'abogado', '法务', '法律', 'कानूनी'],
  ['conformité', 'compliance', 'rgpd', 'gdpr', 'cumplimiento', '合规', 'अनुपालन'],
  ['rh', 'hr', 'ressources humaines', 'human resources', 'rrhh', 'recursos humanos', '人力资源', 'मानव संसाधन'],
  ['recrutement', 'recruter', 'recrute', 'candidat', 'candidats', 'recruit', 'recruiting', 'recruitment', 'hiring', 'hire', 'candidate', 'job post', 'offre d emploi', 'embauche', 'embaucher', 'entretien d embauche', 'job interview', 'interview prep', 'contratar', 'contratación', 'selección de personal', '招聘', 'भर्ती'],
  ['onboarding', 'intégration', 'arrivée', 'incorporación', '入职', 'ऑनबोर्डिंग'],
  ['marketing', 'campagne', 'campagnes', 'campaign', 'campaigns', 'campaña', 'publicité', 'advertising', 'ads', 'publicidad', '营销', '市场营销', 'मार्केटिंग', 'अभियान'],
  ['réseaux sociaux', 'social media', 'social', 'linkedin', 'instagram', 'facebook', 'tiktok', 'post', 'posts', 'redes sociales', 'community manager', 'campaign', 'content creation', '社交媒体', 'सोशल मीडिया'],
  ['newsletter', 'infolettre', 'email sequence', 'mailing', 'boletín', '简报', 'न्यूज़लेटर'],
  ['seo', 'référencement', 'référencement naturel', 'search engine optimization', 'posicionamiento', '搜索引擎优化', 'एसईओ'],
  ['marque', 'brand', 'branding', 'marca', 'charte graphique', '品牌', 'ब्रांड'],
  ['vendre', 'vente', 'ventes', 'commercial', 'sales', 'sell', 'prospect', 'prospects', 'prospection', 'prospecter', 'crm', 'devis', 'offre commerciale', 'proposition commerciale', 'sales proposal', 'propuesta comercial', 'vender', 'ventas', 'lead', 'leads', 'trouver des clients', 'nouveaux clients', 'find customers', 'lead generation', 'encontrar clientes', 'clientes potenciales', '销售', '获客', 'बिक्री', 'सेल्स'],
  ['support', 'service client', 'relation client', 'réclamation', 'customer support', 'customer service', 'ticket', 'tickets', 'atención al cliente', 'soporte', '客服', '客户支持', 'सहायता', 'ग्राहक सेवा'],
  ['client', 'clients', 'customer', 'customers', 'cliente', 'clientes', '客户', 'ग्राहक', 'ग्राहकों'],
  ['finance', 'finances', 'financier', 'financial', 'finanzas', '财务', '金融', 'वित्त'],
  ['comptabilité', 'comptable', 'accounting', 'journal entry', 'contabilidad', '会计', 'लेखांकन'],
  ['facture', 'factures', 'facturation', 'invoice', 'invoices', 'invoicing', 'factura', 'facturas', '发票', 'चालान', 'इनवॉइस'],
  ['relancer', 'relance', 'relances', 'impayé', 'impayée', 'impayés', 'reminder', 'overdue', 'chase', 'follow up', 'recordatorio', '催款', 'रिमाइंडर'],
  ['budget', 'budgets', 'trésorerie', 'cash flow', 'presupuesto', '预算', 'बजट'],
  ['bourse', 'actions', 'investissement', 'investir', 'investment', 'equity', 'stocks', 'inversión', '投资', '股票', 'निवेश'],
  ['paiement', 'paiements', 'payment', 'payments', 'stripe', 'pago', 'pagos', '支付', 'भुगतान'],
  ['petite entreprise', 'tpe', 'pme', 'auto entrepreneur', 'indépendant', 'freelance', 'small business', 'pequeña empresa', 'autónomo', '小企业', 'छोटा व्यवसाय'],
  ['entreprise', 'company', 'business', 'empresa', '公司', '企业', 'कंपनी', 'व्यवसाय'],
  ['réunion', 'réunions', 'meeting', 'meetings', 'ordre du jour', 'minutes', 'reunión', 'reuniones', '会议', 'मीटिंग', 'बैठक'],
  ['compte rendu', 'comptes rendus', 'meeting notes', 'minutes', 'status report', 'call summary', 'meeting summary', 'résumer une réunion', 'résumer mes réunions', 'résumé de réunion', 'compte rendu de réunion', 'comptes rendus de réunion', 'notes de réunion', 'summarize a meeting', 'summarize meetings', 'summarize my meetings', 'resumir una reunión', 'resumen de reunión', 'acta', '会议纪要', '总结会议', '会议记录', 'transcribe', 'meeting intelligence'],
  ['journée', 'agenda', 'calendrier', 'calendar', 'calendario', 'tâches', 'tâche', 'tasks', 'task', 'tareas', 'todo', 'organiser', 'productivité', 'productivity', 'productividad', '日程', '任务', '效率', 'दिन', 'कार्य'],
  ['projet', 'gestion de projet', 'project management', 'roadmap', 'feuille de route', 'gestión de proyectos', '项目管理', 'प्रोजेक्ट'],
  ['planifier', 'plan', 'planning', 'planificar', '规划', '计划', 'योजना'],
  ['spécification', 'spécifications', 'cahier des charges', 'specification', 'spec', 'prd', 'especificación', '规格', 'विनिर्देश'],
  ['email', 'emails', 'e mail', 'e mails', 'mail', 'mails', 'courriel', 'courriels', 'correo', 'correos', 'gmail', 'outlook', 'inbox', '邮件', '电子邮件', 'ईमेल'],
  ['recherche', 'rechercher', 'search', 'research', 'buscar', 'investigación', '搜索', '研究', 'खोज'],
  ['veille', 'veille concurrentielle', 'concurrence', 'concurrents', 'concurrent', 'competitive', 'competitors', 'competitive analysis', 'competencia', 'competidores', '竞争', '竞品', 'प्रतिस्पर्धा'],
  ['fiable', 'vérifier', 'verify', 'sources', 'fact check', 'fact checking', 'doublecheck', 'verificar', '核实', 'सत्यापन'],
  ['objectif', 'objectifs', 'goal', 'goals', 'objetivo', 'objetivos', '目标', 'लक्ष्य'],
  // Data
  ['données', 'data', 'datos', 'statistiques', 'statistics', 'dashboard', 'tableau de bord', 'tableaux de bord', '数据', 'डेटा'],
  ['graphique', 'graphiques', 'chart', 'charts', 'data visualization', 'visualization', 'gráfico', 'gráficos', '图表', 'चार्ट'],
  ['analyser', 'analyse', 'analysis', 'analyze', 'analizar', 'análisis', '分析', 'विश्लेषण'],
  ['base de données', 'bases de données', 'database', 'databases', 'sql', 'postgres', 'postgresql', 'base de datos', 'bases de datos', '数据库', 'डेटाबेस'],
  // Pictures, sound, look
  ['design', 'maquette', 'maquettes', 'mockup', 'interface', 'ui', 'ux', 'diseño', 'maqueta', '设计', 'डिज़ाइन'],
  ['image', 'images', 'illustration', 'illustrations', 'dessin', 'dessiner', 'art', 'poster', 'affiche', 'flyer', 'logo', 'imagen', 'imágenes', 'cartel', 'visuel', 'canvas', '图片', '海报', '图像', 'चित्र', 'पोस्टर', 'छवि'],
  ['voix', 'voix off', 'voice', 'voiceover', 'speech', 'text to speech', 'audio', 'podcast', 'narration', 'voz', '语音', 'आवाज़'],
  ['vidéo', 'vidéos', 'video', 'videos', 'remotion', '视频', 'वीडियो'],
  ['capture d écran', 'captures d écran', 'screenshot', 'screenshots', 'captura de pantalla', '截图', 'स्क्रीनशॉट'],
  // Web and software
  ['site', 'site web', 'site internet', 'website', 'websites', 'landing page', 'page web', 'pages web', 'web page', 'sitio web', 'página web', 'frontend', 'web', '网站', '网页', 'वेबसाइट'],
  ['navigateur', 'browser', 'navegador', 'scraping', 'scrape', 'scraper', '浏览器', 'ब्राउज़र'],
  ['application mobile', 'applications mobiles', 'mobile app', 'mobile', 'iphone', 'android', 'ios', 'aplicación móvil', 'móvil', '手机应用', '移动应用', 'मोबाइल ऐप', 'मोबाइल'],
  ['code', 'codigo', 'coder', 'programme', 'programmer', 'programmation', 'programming', 'développer', 'développement', 'development', 'desarrollo', '代码', 'कोड'],
  ['test', 'tests', 'tester', 'testing', 'prueba', 'pruebas', 'probar', 'qa', '测试', 'परीक्षण', 'टेस्ट'],
  ['git', 'github', 'pull request', 'pull requests', 'pr', 'commit', 'merge', 'fusion', 'fusionner', 'branche', 'branch', '拉取请求'],
  ['sécurité', 'security', 'seguridad', 'vulnérabilité', 'vulnerability', 'faille', 'failles', '安全', 'सुरक्षा'],
  ['déployer', 'deploy', 'deployment', 'déploiement', 'mettre en ligne', 'mise en ligne', 'publier', 'desplegar', 'hébergement', 'héberger', 'hosting', '部署', 'डिप्लॉय'],
  ['refactoriser', 'refactoring', 'refactor', 'simplifier', 'simplify', 'refactorizar', '重构', 'रीफ़ैक्टर'],
  // What the catalog is about
  ['créer', 'création', 'create', 'creator', 'crear', '创建', 'बनाना'],
  ['compétence', 'compétences', 'skill', 'skills', 'habilidad', 'habilidades', '技能', 'स्किल'],
  ['agent', 'agents', 'subagent', 'assistant', 'agente', 'agentes', '智能体', 'एजेंट'],
];
/** Every form (a word or a phrase, normalized), with those that stand for it. */
const SYNONYMS = new Map<string, Set<string>>();
for (const group of GROUPS) {
  const forms = group.map(normalize);
  for (const form of forms) {
    const all = SYNONYMS.get(form) ?? new Set<string>();
    for (const other of forms) if (other !== form) all.add(other);
    SYNONYMS.set(form, all);
  }
}
const CJK = /[\u3400-\u9fff]/;
const longestFirst = (a: string, b: string): number => b.length - a.length;
const PHRASES = [...SYNONYMS.keys()].filter((f) => f.includes(' ')).sort(longestFirst);
const CJK_WORDS = [...SYNONYMS.keys(), ...GENERIC].filter((w) => CJK.test(w)).sort(longestFirst);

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
  // What is left between known words is mostly small words (我的, 一个): kept only when nothing is known.
  return found.length > 0 ? found : [word];
}

/** A word or a phrase of the request. */
export interface Term {
  word: string;
  /** Words and phrases that mean the same, in every language. */
  synonyms: string[];
  /** Beginning shared by the forms of a long word ("résumer", "résumé"). */
  stem?: string;
}

/** A request, read: the whole of it (a package of that very name comes first) and its words. */
export interface Query {
  whole: string;
  terms: Term[];
}

export function parseQuery(q: string): Query {
  const whole = normalize(q);
  let rest = ` ${whole} `;
  const found: string[] = [];
  for (const phrase of PHRASES) {
    if (!rest.includes(` ${phrase} `)) continue;
    found.push(phrase);
    rest = rest.split(` ${phrase} `).join('  ');
  }
  const all = [...new Set([...found, ...rest.split(' ').filter(Boolean).flatMap(splitCjk)])];
  const meaningful = all.filter((w) => !SMALL.has(w));
  const precise = meaningful.filter((w) => !GENERIC.has(w));
  const kept = precise.length > 0 ? precise : meaningful.length > 0 ? meaningful : all;
  return {
    whole,
    terms: kept.map((word) => ({
      word,
      synonyms: [...(SYNONYMS.get(word) ?? [])],
      ...(/^[a-z]{8,}$/.test(word) ? { stem: word.slice(0, -2) } : {}),
    })),
  };
}

export interface SearchDoc {
  name: string;
  /** Clear names, in every language. */
  titles?: string[];
  tags: string[];
  /** Names of the skills, agents and commands inside. */
  parts?: string[];
  /** Descriptions in every language, source. */
  text: string;
  /** Examples of requests, in every language: the closest thing to how people ask. */
  examples?: string[];
}

export interface Match {
  /** Words of the request found. */
  matched: number;
  score: number;
}

/** A normalized text put between spaces, with its words: most forms are looked for without reading it. */
interface ReadyText {
  text: string;
  words: Set<string>;
}

/** How well a form is found in a text: as a word of its own (1), as the beginning of one (0.7). */
function found({ text, words }: ReadyText, form: string, begins: boolean): number {
  if (CJK.test(form)) return text.includes(form) ? 1 : 0;
  const space = form.indexOf(' ');
  // Plurals of short words; the beginning of longer ones.
  if (space < 0) {
    if (words.has(form)) return 1;
    if (form.length >= 3 && (words.has(`${form}s`) || words.has(`${form}es`))) return 0.9;
  } else if (words.has(form.slice(0, space))) {
    if (text.includes(` ${form} `)) return 1;
    if (text.includes(` ${form}s `) || text.includes(` ${form}es `)) return 0.9;
  }
  return begins && form.length >= 5 && text.includes(` ${form}`) ? 0.7 : 0;
}

// Worth of each place, for the word itself.
const PLACES = { name: 90, titles: 90, tags: 30, parts: 35, text: 20, examples: 15 };
type Place = keyof typeof PLACES;
/** Added for each word of the request found: matching more of the need wins over matching one word well. */
const PER_WORD = 60;

/** A package ready to be searched: its texts normalized, once for all the requests. */
export interface ReadyDoc {
  places: Record<Place, ReadyText>;
  name: string;
  nameLength: number;
}

export function readyDoc(doc: SearchDoc): ReadyDoc {
  const pad = (list: string[]): ReadyText => {
    const text = ` ${list.map(normalize).join('  ')} `;
    return { text, words: new Set(text.split(' ').filter(Boolean)) };
  };
  return {
    places: {
      name: pad([doc.name]),
      titles: pad(doc.titles ?? []),
      tags: pad(doc.tags),
      parts: pad(doc.parts ?? []),
      text: pad([doc.text]),
      examples: pad(doc.examples ?? []),
    },
    name: normalize(doc.name),
    nameLength: Math.max(1, words(doc.name).length),
  };
}

/**
 * Where the words of the request appear in a package. The word itself counts more than a synonym,
 * the best place counts in full and the others a little.
 */
export function matchDoc({ places, name, nameLength }: ReadyDoc, query: Query): Match {
  let matched = 0;
  let score = name === query.whole ? 1000 : 0;
  for (const { word, synonyms, stem } of query.terms) {
    const worth = (Object.keys(PLACES) as Place[]).map((place) => {
      const { text } = places[place];
      let w = found(places[place], word, true);
      // A part of a name as typed: "script" in typescript-mcp-expert.
      if (w === 0 && place === 'name' && word.length >= 3)
        w = text.includes(` ${word}`) ? 0.6 : word.length >= 5 && text.includes(word) ? 0.3 : 0;
      if (w < 0.6 && stem && text.includes(` ${stem}`)) w = 0.6;
      if (w < 0.6) for (const s of synonyms) w = Math.max(w, found(places[place], s, false) * 0.6);
      // A name about this only: "code-review" before "sql-code-review".
      if (place === 'name') w *= 0.9 + 0.1 / nameLength;
      return w * PLACES[place];
    });
    const best = Math.max(...worth);
    if (best === 0) continue;
    matched += 1;
    score += PER_WORD + best + 0.2 * (worth.reduce((a, b) => a + b, 0) - best);
  }
  return { matched, score };
}

/**
 * Which matches are kept, given all of them. Those that do most of what is asked stay, with those
 * that do a part of it just as well; the others are left out ("répondre à un client" is not about
 * every package that names a client). Nothing is kept when no package has half of the words.
 */
export function keeper(matches: Match[], query: Query): (m: Match) => boolean {
  const most = Math.max(0, ...matches.map((m) => m.matched));
  const half = Math.max(1, Math.ceil(query.terms.length / 2));
  const top = Math.max(0, ...matches.map((m) => m.score));
  return (m) => m.matched >= half && (m.matched === most || m.score >= 0.85 * top);
}

/** The catalog answers only a part of the request: some of its words are found nowhere together. */
export function isPartial(matches: Match[], query: Query): boolean {
  return query.terms.length > 0 && Math.max(0, ...matches.map((m) => m.matched)) < query.terms.length;
}
