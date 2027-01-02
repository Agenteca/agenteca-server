// Search by need: "relire mon code", "préparer un tableau", "summarize a contract". A request is cut
// into words and set phrases, compared without accents; small words are dropped, and each word also
// stands for its synonyms in the five languages of the site. Words are compared with whole words,
// never inside them ("hr" is not in "threat"). A package is ranked by where the request is found
// (its name, its titles, its tags, what it contains, its texts) and by how much of it is.

/**
 * Lower case, without accents, punctuation turned into spaces. Chinese and Hindi letters are kept, and
 * a Latin word is set apart from the Chinese around it ("做一个PPT").
 */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/([\u3400-\u9fff])(?=[a-z0-9])/g, '$1 ')
    .replace(/([a-z0-9])(?=[\u3400-\u9fff])/g, '$1 ')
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
      'i we you it and or how when what some any from into by all up out off there here very too also more no ' +
      'el la los las un una unos unas de del al y o en con sin por para mi mis tu tus su sus nuestro nuestra este esta estos estas que es ' +
      'son ser como lo le les se cuando todo todos ' +
      'का के की को में से और एक है हैं मेरे मेरा मेरी अपने अपना अपनी लिए पर यह वह कैसे',
  ),
);
// Words that say little about the need: searched only when the request has nothing else.
const GENERIC = new Set(
  words(
    'creer cree faire fais faire fait preparer prepare generer gerer utiliser obtenir mettre veux voudrais peux pouvoir ameliorer information informations info ' +
      'aide aider besoin trouver chercher avoir nouveau nouvelle bon bonne petit petite automatiser automatiquement ' +
      'online take turn create make prepare generate get use manage can do does want need help me please find new good automate automatically improve ' +
      'crear preparar generar usar gestionar hacer quiero puedo ayuda necesito encontrar nuevo nueva automatizar mejorar ' +
      'skill skills extension extensions plugin plugins outil outils tool tools competence competences habilidad habilidades ' +
      'ia ai 技能 扩展 创建 制作 生成 做 帮我 我想 我的 一个 一篇 一份 一张 बनाना बनाएं बनाओ मदद करना करें चाहिए तैयार स्किल',
  ),
);

// Words that go with any subject ("write tests", "easy dinner ideas"): the subject is what counts.
const MINOR = new Set(
  words(
    'ecrire redige rediger redaction write writing draft escribir redactar 写 撰写 लिखना लिखें ' +
      'analyser analyse analyze analysis analizar analisis 分析 विश्लेषण ' +
      'edit edition editer modifier retoucher editar modificar 编辑 संपादित ' +
      'query queries requete requetes consulta consultas 查询 ' +
      'idea ideas idee idees thing things chose choses cosa cosas easy easily easier simple facile facilement facil quick quickly vite ' +
      'better best mieux meilleur meilleure mejor today tonight tomorrow every aujourd hui soir demain hoy manana ' +
      'learn learning apprendre aprender 学习 学会 सीखना ' +
      'mother father mum mom dad wife husband friend friends mere pere maman papa mari ami amie amis madre padre mama marido amigo amiga 妈妈 爸爸 朋友 माँ पिता दोस्त ' +
      'week month year day semaine mois annee jour semana mes dia 今天 今晚 明天 आज कल विचार',
  ),
);

// Each group is one need: a word or a phrase of the request stands for all those of its group.
// A word may belong to several groups. Written as people write them; compared once normalized.
// prettier-ignore
const GROUPS: string[][] = [
  // Reading and writing
  ['relire', 'relecture', 'revue', 'review', 'reviewer', 'revisar', 'revisión', 'vérifier', 'critique', '审查', '审核', '审阅', 'समीक्षा'],
  ['corriger', 'correction', 'fix', 'corregir', 'réparer', '修改', 'सुधार'],
  ['débugger', 'déboguer', 'debug', 'debugger', 'debugging', 'bug', 'bugs', 'dépanner', 'erreur', 'erreurs', 'error', 'errors', 'errores', 'troubleshoot', 'depurar', '调试', '修复', '错误', 'डिबग', 'त्रुटि'],
  ['rédiger', 'rédige', 'écrire', 'rédaction', 'write', 'writing', 'writer', 'draft', 'escribir', 'redactar', 'article', 'blog', 'content', 'contenu', '写作', '撰写', '文章', '写', 'लेखन', 'लिखना', 'लिखें'],
  ['répondre', 'réponse', 'réponses', 'reply', 'respond', 'response', 'answer', 'responder', 'respuesta', '回复', 'जवाब', 'उत्तर'],
  ['résumer', 'résumé', 'synthèse', 'synthétiser', 'summarize', 'summary', 'summarise', 'resumir', 'resumen', 'digest', '总结', '摘要', 'सारांश'],
  ['traduire', 'traduction', 'traducteur', 'translate', 'translation', 'translator', 'traducir', 'traducción', '翻译', 'अनुवाद'],
  ['transcrire', 'transcription', 'transcribe', 'transcript', 'dictée', 'speech to text', 'audio to text', 'voice to text', 'audio en texte', 'audio a texto', 'transcribir', 'transcripción', '转录', '转写', 'ट्रांसक्राइब'],
  ['trier', 'tri', 'triage', 'classer', 'ranger', 'sort', 'clasificar', '分类', '整理', 'छाँटना'],
  // Documents
  ['tableau', 'tableaux', 'tableur', 'feuille de calcul', 'spreadsheet', 'spreadsheets', 'sheet', 'sheets', 'excel', 'xlsx', 'hoja de cálculo', 'csv', 'google sheets', '表格', '电子表格', 'स्प्रेडशीट', 'शीट', 'एक्सेल'],
  ['word', 'docx', 'doc', '文档', 'वर्ड'],
  ['document', 'documents', 'documento', 'documentos', '文档', '文件', 'दस्तावेज़'],
  ['courrier', 'lettre', 'letter', 'carta', 'docx', '信函', 'पत्र'],
  ['présentation', 'présentations', 'diaporama', 'slides', 'slide', 'slideshow', 'deck', 'ppt', 'pptx', 'powerpoint', 'presentación', '演示文稿', '演示', '幻灯片', 'प्रस्तुति', 'प्रेज़ेंटेशन'],
  ['pdf', 'pdfs', 'पीडीएफ'],
  ['lettre de motivation', 'cover letter', 'cv', 'career', 'job search', 'find a job', 'chercher un emploi', 'trouver un emploi', 'recherche d emploi', 'carta de presentación', 'buscar empleo', '求职', '找工作', '求职信', 'नौकरी', 'find me a job', 'look for a job', 'looking for a job', 'chercher du travail', 'cherche du travail', 'trouver du travail', 'cherche un emploi', 'busco trabajo', 'buscar trabajo', 'buscar un trabajo', 'encontrar trabajo', '找份工作', 'नौकरी की खोज', 'नौकरी ढूँढना'],
  ['cv', 'curriculum', 'curriculum vitae', 'hiring screener', 'hoja de vida', '简历', '履历', 'रिज़्यूमे', 'बायोडाटा'],
  ['schéma', 'diagramme', 'organigramme', 'diagram', 'diagrams', 'flowchart', 'drawio', 'diagrama', '图表', '流程图', 'आरेख'],
  ['résultats trimestriels', 'rapport trimestriel', 'quarterly report', 'quarterly results', 'quarterly earnings', 'earnings', 'informe trimestral', '季度报告', 'तिमाही रिपोर्ट'],
  ['rapport', 'rapports', 'report', 'reports', 'informe', 'informes', '报告', 'रिपोर्ट'],
  ['documentation', 'docs', 'readme', 'documentación', 'technical writer', 'procédure', 'procédures', '技术文档', 'दस्तावेज़ीकरण'],
  ['base de connaissances', 'knowledge base', 'faq', 'wiki', 'kb', 'base de conocimientos', '知识库', 'ज्ञानकोष'],
  // Work
  ['contrat', 'contrats', 'contract', 'contracts', 'contrato', 'contratos', 'clause', 'cláusula', 'nda', 'accord de confidentialité', '合同', 'अनुबंध'],
  ['juridique', 'juriste', 'avocat', 'droit', 'legal', 'lawyer', 'jurídico', 'abogado', '法务', '法律', 'कानूनी'],
  ['rgpd', 'gdpr', 'privacy', 'vie privée', 'données personnelles', 'personal data', 'confidentialité', 'privacidad', 'datos personales', '隐私', '个人数据', 'गोपनीयता'],
  ['conformité', 'compliance', 'rgpd', 'gdpr', 'cumplimiento', '合规', 'अनुपालन'],
  ['employé', 'employés', 'salarié', 'salariés', 'employee', 'employees', 'staff', 'empleado', 'empleados', 'ressources humaines', 'human resources', 'hr', '员工', 'कर्मचारी'],
  ['rh', 'hr', 'ressources humaines', 'human resources', 'rrhh', 'recursos humanos', '人力资源', 'मानव संसाधन'],
  ['recrutement', 'recruter', 'recrute', 'candidat', 'candidats', 'recruit', 'recruiting', 'recruitment', 'hiring', 'hire', 'candidate', 'job post', 'offre d emploi', 'fiche de poste', 'job description', 'embauche', 'embaucher', 'entretien d embauche', 'job interview', 'interview prep', 'contratar', 'contratación', 'selección de personal', '招聘', 'भर्ती'],
  ['onboarding', 'intégration', 'arrivée', 'incorporación', '入职', 'ऑनबोर्डिंग'],
  ['marketing', 'campagne', 'campagnes', 'campaign', 'campaigns', 'campaña', 'publicité', 'advertising', 'ads', 'publicidad', '营销', '市场营销', 'मार्केटिंग', 'अभियान'],
  ['réseaux sociaux', 'social media', 'social', 'linkedin', 'instagram', 'facebook', 'tiktok', 'post', 'posts', 'redes sociales', 'community manager', 'campaign', 'content creation', 'linkedin post', 'post linkedin', 'instagram post', 'post instagram', '社交媒体', 'सोशल मीडिया'],
  ['newsletter', 'infolettre', 'email sequence', 'mailing', 'boletín', '电子报', '新闻通讯', 'न्यूज़लेटर'],
  ['seo', 'référencement', 'référencement naturel', 'search engine optimization', 'posicionamiento', '搜索引擎优化', 'एसईओ'],
  ['marque', 'brand', 'branding', 'marca', 'charte graphique', '品牌', 'ब्रांड'],
  ['vendre', 'vente', 'ventes', 'commercial', 'sales', 'sell', 'prospect', 'prospects', 'prospection', 'prospecter', 'crm', 'devis', 'offre commerciale', 'proposition commerciale', 'sales proposal', 'propuesta comercial', 'vender', 'ventas', 'lead', 'leads', 'trouver des clients', 'nouveaux clients', 'find customers', 'lead generation', 'chercher des clients', 'get customers', 'encontrar clientes', 'buscar clientes', 'conseguir clientes', 'clientes potenciales', '销售', '获客', '找客户', 'बिक्री', 'सेल्स'],
  ['boutique', 'boutique en ligne', 'shop', 'online shop', 'online store', 'e commerce', 'ecommerce', 'shopify', 'tienda', 'tienda online', 'tienda en línea', '网店', '电商', 'ऑनलाइन दुकान'],
  ['support', 'service client', 'relation client', 'réclamation', 'customer support', 'customer service', 'ticket', 'tickets', 'atención al cliente', 'soporte', '客服', '客户支持', 'सहायता', 'ग्राहक सेवा'],
  ['client', 'clients', 'customer', 'customers', 'cliente', 'clientes', '客户', 'ग्राहक', 'ग्राहकों'],
  ['finance', 'finances', 'financier', 'financial', 'finanzas', '财务', '金融', 'वित्त'],
  ['comptabilité', 'comptable', 'accounting', 'journal entry', 'contabilidad', '会计', 'लेखांकन'],
  ['facture', 'factures', 'facturation', 'invoice', 'invoices', 'invoicing', 'factura', 'facturas', '发票', 'चालान', 'इनवॉइस'],
  ['relancer', 'relance', 'relances', 'impayé', 'impayée', 'impayés', 'reminder', 'overdue', 'chase', 'follow up', 'recordatorio', '催款', 'रिमाइंडर'],
  ['budget', 'budgets', 'trésorerie', 'cash flow', 'presupuesto', '预算', 'बजट'],
  ['bourse', 'investissement', 'investissements', 'investir', 'invest', 'investment', 'investing', 'equity research', 'equities', 'stock', 'stocks', 'stock market', 'stock analysis', 'actions en bourse', 'inversión', 'bolsa', '投资', '股票', 'निवेश'],
  ['paiement', 'paiements', 'payment', 'payments', 'stripe', 'pago', 'pagos', '支付', 'भुगतान'],
  ['petite entreprise', 'tpe', 'pme', 'auto entrepreneur', 'indépendant', 'freelance', 'small business', 'pequeña empresa', 'autónomo', '小企业', 'छोटा व्यवसाय'],
  ['entreprise', 'company', 'business', 'empresa', '公司', '企业', 'कंपनी', 'व्यवसाय'],
  ['réunion', 'réunions', 'meeting', 'meetings', 'ordre du jour', 'minutes', 'reunión', 'reuniones', '会议', 'मीटिंग', 'बैठक'],
  ['compte rendu', 'comptes rendus', 'meeting notes', 'minutes', 'status report', 'call summary', 'meeting summary', 'résumer une réunion', 'résumer mes réunions', 'résumé de réunion', 'compte rendu de réunion', 'comptes rendus de réunion', 'notes de réunion', 'summarize a meeting', 'summarize meetings', 'summarize my meetings', 'resumir una reunión', 'resumen de reunión', 'acta', '会议纪要', '总结会议', '会议记录', 'transcribe', 'meeting intelligence'],
  ['journée', 'agenda', 'calendrier', 'calendar', 'calendario', 'tâches', 'tâche', 'tasks', 'task', 'tareas', 'todo', 'organiser', 'productivité', 'productivity', 'productividad', 'google calendar', '日程', '任务', '效率', 'दिन', 'कार्य'],
  ['projet', 'gestion de projet', 'project management', 'roadmap', 'feuille de route', 'gestión de proyectos', '项目管理', 'प्रोजेक्ट'],
  ['planifier', 'plan', 'planning', 'planificar', '规划', '计划', 'योजना'],
  ['spécification', 'spécifications', 'cahier des charges', 'specification', 'spec', 'prd', 'especificación', '规格', 'विनिर्देश'],
  ['email', 'emails', 'e mail', 'e mails', 'mail', 'mails', 'courriel', 'courriels', 'correo', 'correos', 'gmail', 'outlook', 'inbox', '邮件', '电子邮件', 'ईमेल'],
  ['recherche', 'rechercher', 'search', 'research', 'buscar', 'investigación', '搜索', '研究', 'खोज'],
  ['veille', 'veille concurrentielle', 'concurrence', 'concurrents', 'concurrent', 'competitive', 'competitors', 'competitive analysis', 'competencia', 'competidores', '竞争', '竞品', 'प्रतिस्पर्धा'],
  ['fiable', 'vérifier', 'verify', 'sources', 'fact check', 'fact checking', 'doublecheck', 'verificar', '核实', 'सत्यापन'],
  ['objectif', 'objectifs', 'goal', 'goals', 'objetivo', 'objetivos', '目标', 'लक्ष्य'],
  // Data
  ['données', 'data', 'datos', 'data analysis', 'data analytics', 'analyze data', 'analyse de données', 'analyser des données', 'analyser mes données', 'análisis de datos', 'analizar datos', '数据分析', '分析数据', 'डेटा विश्लेषण', 'statistiques', 'statistics', 'dashboard', 'tableau de bord', 'tableaux de bord', '数据', 'डेटा'],
  ['graphique', 'graphiques', 'chart', 'charts', 'data visualization', 'visualization', 'gráfico', 'gráficos', '图表', 'चार्ट'],
  ['analyser', 'analyse', 'analysis', 'analyze', 'analizar', 'análisis', '分析', 'विश्लेषण'],
  ['base de données', 'bases de données', 'database', 'databases', 'sql', 'postgres', 'postgresql', 'base de datos', 'bases de datos', '数据库', 'डेटाबेस'],
  // Pictures, sound, look
  ['design', 'maquette', 'maquettes', 'mockup', 'interface', 'ui', 'ux', 'diseño', 'diseñar', 'maqueta', '设计', 'डिज़ाइन'],
  ['image', 'images', 'photo', 'photos', 'foto', 'fotos', '照片', 'फ़ोटो', 'illustration', 'illustrations', 'dessin', 'dessiner', 'art', 'poster', 'affiche', 'flyer', 'logo', 'imagen', 'imágenes', 'cartel', 'visuel', 'canvas', '图片', '海报', '图像', 'चित्र', 'पोस्टर', 'छवि'],
  ['voix', 'voix off', 'voice', 'voiceover', 'speech', 'text to speech', 'texte en audio', 'texto a voz', 'audio', 'podcast', 'narration', 'voz', '语音', 'आवाज़'],
  ['vidéo', 'vidéos', 'video', 'videos', 'remotion', '视频', 'वीडियो'],
  ['capture d écran', 'captures d écran', 'screenshot', 'screenshots', 'captura de pantalla', '截图', 'स्क्रीनशॉट'],
  // Web and software
  ['site', 'site web', 'site internet', 'website', 'websites', 'landing page', 'page web', 'pages web', 'web page', 'sitio web', 'página web', 'frontend', 'web', '网站', '网页', 'वेबसाइट'],
  ['navigateur', 'browser', 'navegador', '浏览器', 'ब्राउज़र'],
  ['scraping', 'web scraping', 'scrape', 'scraper', 'crawl', 'crawler', 'crawling', 'collect data', 'collect web data', 'collecter des données', 'extraire des données', 'extraer datos', '抓取', '爬虫', 'स्क्रैपिंग'],
  ['deep research', 'web search', 'search the web', 'recherche approfondie', 'recherche web', 'rechercher sur internet', 'chercher sur internet', 'recherche sur internet', 'investigación profunda', 'buscar en internet', '深度研究', '网络搜索', '上网搜索', 'वेब खोज'],
  ['application mobile', 'applications mobiles', 'mobile app', 'mobile', 'iphone', 'android', 'ios', 'aplicación móvil', 'móvil', '手机应用', '移动应用', 'मोबाइल ऐप', 'मोबाइल'],
  ['code', 'codigo', 'coder', 'programme', 'programmer', 'programmation', 'programming', 'développer', 'développement', 'development', 'desarrollo', '代码', 'कोड'],
  ['test', 'tests', 'tester', 'testing', 'prueba', 'pruebas', 'probar', 'qa', '测试', 'परीक्षण', 'टेस्ट'],
  ['commit', 'commits', 'commit message', 'commit messages', 'save my code', 'sauvegarder mon code', 'enregistrer mon code', 'guardar mi código', 'message de commit', 'messages de commit', 'mensaje de commit', '提交信息'],
  ['github actions', 'ci cd', 'continuous integration', 'intégration continue', 'integración continua', '持续集成'],
  ['javascript', 'js', 'typescript', 'ts', 'node js', 'nodejs'],
  ['kubernetes', 'k8s', 'kubectl', 'aks'],
  ['google drive', 'onedrive', 'sharepoint', 'dropbox'],
  ['git', 'github', 'pull request', 'pull requests', 'pr', 'commit', 'merge', 'fusion', 'fusionner', 'branche', 'branch', '拉取请求'],
  ['performance', 'performances', 'plus rapide', 'rapide', 'fast', 'faster', 'speed', 'speed up', 'vitesse', 'lent', 'slow', 'optimiser', 'optimize', 'optimise', 'optimization', 'rendimiento', 'más rápido', 'optimizar', '性能', '优化', 'गति', 'प्रदर्शन'],
  ['sécurité', 'security', 'seguridad', 'security audit', 'security review', 'audit de sécurité', 'auditoría de seguridad', '安全审计', 'vulnérabilité', 'vulnerability', 'faille', 'failles', '安全', 'सुरक्षा'],
  ['déployer', 'deploy', 'deployment', 'déploiement', 'mettre en ligne', 'mise en ligne', 'publier', 'desplegar', 'hébergement', 'héberger', 'hosting', '部署', 'डिप्लॉय'],
  ['refactoriser', 'refactoring', 'refactor', 'simplifier', 'simplify', 'refactorizar', '重构', 'रीफ़ैक्टर'],
  // Trades and services of the catalog
  ['devis', 'quote', 'quotes', 'quotation', 'proposal', 'cotización', '报价', '报价单', 'कोटेशन'],
  ['formulaire', 'formulaires', 'form', 'forms', 'formulario', 'formularios', '表单', 'फ़ॉर्म'],
  ['sondage', 'sondages', 'enquête', 'questionnaire', 'survey', 'surveys', 'encuesta', 'encuestas', 'typeform', 'jotform', 'tally', '问卷', 'सर्वेक्षण'],
  ['signature', 'signer', 'sign', 'esign', 'firma', 'firmar', '签名', '签署', 'हस्ताक्षर'],
  ['litige', 'litiges', 'procès', 'contentieux', 'litigation', 'lawsuit', 'lawsuits', 'dispute', 'litigio', 'juicio', '诉讼', 'मुकदमा', 'मुकदमे'],
  ['brevet', 'brevets', 'patent', 'patents', 'trademark', 'trademarks', 'copyright', 'propriété intellectuelle', 'intellectual property', 'patente', 'patentes', '专利', '商标', 'पेटेंट', 'ट्रेडमार्क'],
  ['licenciement', 'congé', 'congés', 'leave', 'dismissal', 'termination', 'despido', 'vacaciones', '解雇', '休假', 'छुट्टी'],
  ['entretien annuel', 'évaluation annuelle', 'performance review', 'performance reviews', 'appraisal', 'evaluación de desempeño', '绩效评估'],
  ['paie', 'fiche de paie', 'bulletin de paie', 'salaire', 'salaires', 'payroll', 'salary', 'salaries', 'compensation', 'nómina', 'salario', '工资', 'वेतन'],
  ['note de frais', 'notes de frais', 'dépenses', 'expense', 'expenses', 'expense report', 'expense reports', 'gastos', '报销', '费用', 'खर्च'],
  ['prévision', 'prévisions', 'forecast', 'forecasts', 'forecasting', 'projection', 'projections', 'previsión', 'previsiones', '预测', 'पूर्वानुमान'],
  ['valorisation', 'valuation', 'valuations', 'valoración', '估值', 'मूल्यांकन'],
  ['appel d offres', 'appels d offres', 'marché public', 'marchés publics', 'tender', 'tenders', 'government contracts', 'licitación', 'licitaciones', '招标', 'निविदा'],
  ['immobilier', 'real estate', 'inmobiliaria', '房地产', 'रियल एस्टेट'],
  ['colis', 'livraison', 'expédition', 'expédier', 'parcel', 'parcels', 'shipping', 'shipment', 'shipments', 'delivery', 'paquete', 'paquetes', 'envío', 'envíos', '包裹', '快递', '物流', 'पार्सल'],
  ['abonnement', 'abonnements', 'subscription', 'subscriptions', 'suscripción', 'suscripciones', '订阅', 'सदस्यता'],
  ['rendez vous', 'prise de rendez vous', 'appointment', 'appointments', 'booking', 'scheduling', 'cita', 'citas', '预约', 'अपॉइंटमेंट'],
  ['facebook ads', 'meta ads', 'instagram ads', 'google ads', 'publicité facebook', 'publicité en ligne', 'online ads', 'anuncios', 'ad campaign', '广告', 'विज्ञापन'],
  ['notes', 'note', 'prise de notes', 'note taking', 'notas', 'apuntes', '笔记', 'नोट्स'],
  ['fichier', 'fichiers', 'file', 'files', 'archivo', 'archivos', '文件', 'फ़ाइल', 'फ़ाइलें'],
  ['appel', 'appels', 'téléphone', 'call', 'calls', 'phone', 'llamada', 'llamadas', '电话', 'कॉल'],
  ['études', 'étudier', 'étudiant', 'examen', 'examens', 'study', 'student', 'exam', 'exams', 'estudiar', 'estudiante', '学习', '考试', 'पढ़ाई', 'परीक्षा'],
  ['mathématiques', 'maths', 'math', 'mathematics', 'matemáticas', '数学', 'गणित'],
  ['bibliographie', 'citation', 'citations', 'bibliography', 'references', 'références', 'papers', 'literature review', 'revue de littérature', 'articles scientifiques', 'bibliografía', '文献', '参考文献', 'संदर्भ'],
  ['génome', 'génétique', 'adn', 'dna', 'rna', 'genome', 'genomics', 'genetics', 'sequencing', 'genoma', 'genética', '基因', '基因组', 'जीनोम'],
  ['3d', 'cad', 'impression 3d', '3d printing', 'modèle 3d', '3d model', 'impresión 3d', '三维', '3d 打印'],
  ['plan de maison', 'plan d appartement', 'floor plan', 'floor plans', 'house plan', 'building', 'bâtiment', 'plano de casa', '户型图', '平面图', 'फ़्लोर प्लान'],
  ['jeu', 'jeux', 'jeu vidéo', 'jeux vidéo', 'game', 'games', 'video game', 'videojuego', 'videojuegos', 'juego', '游戏', 'गेम'],
  ['carte', 'cartes', 'itinéraire', 'itinéraires', 'map', 'maps', 'directions', 'mapa', 'mapas', '地图', 'नक्शा', 'मानचित्र'],
  // Building and running software
  ['api', 'apis', 'rest api', 'api rest', 'endpoint', 'endpoints', '接口', 'एपीआई'],
  ['connexion', 'se connecter', 'page de connexion', 'login', 'login page', 'log in', 'sign in', 'signin', 'authentification', 'authentication', 'auth', 'sso', 'mot de passe', 'mots de passe', 'password', 'passwords', 'inicio de sesión', 'iniciar sesión', 'autenticación', 'contraseña', '登录', '登录页面', '身份验证', '密码', 'लॉगिन', 'पासवर्ड'],
  ['panne', 'pannes', 'incident', 'incidents', 'outage', 'outages', 'caída', 'incidente', 'incidentes', 'on call', 'astreinte', '故障', '事故', 'घटना'],
  ['surveillance', 'supervision', 'monitoring', 'monitor', 'observability', 'observabilité', 'logs', 'log', 'metrics', 'métriques', 'alertes', 'alerts', 'monitoreo', 'monitorización', 'registros', '监控', '日志', 'निगरानी'],
  ['a b test', 'ab test', 'ab testing', 'a b testing', 'a b tests', 'experiment', 'experiments', 'feature flag', 'feature flags', 'pruebas a b', 'a b 测试'],
  ['analytics', 'product analytics', 'web analytics', 'audience', 'trafic', 'traffic', 'visiteurs', 'visitors', 'statistiques du site', 'website traffic', 'analítica', 'visitantes', '流量', '访客', 'एनालिटिक्स'],
  ['test d intrusion', 'tests d intrusion', 'pentest', 'penetration test', 'penetration testing', 'pruebas de penetración', '渗透测试', 'vulnerabilities', 'attack', 'attacks'],
  ['base vectorielle', 'vector database', 'vector search', 'semantic search', 'rag', 'embeddings', 'recherche sémantique', 'búsqueda semántica', '向量数据库', '语义搜索'],
  ['apprentissage automatique', 'machine learning', 'deep learning', 'ml', 'aprendizaje automático', 'data science', 'datasets', 'modèle d ia', '机器学习', '深度学习', 'मशीन लर्निंग'],
  ['file de messages', 'message queue', 'streaming', 'event streaming', 'queue', 'kafka', 'cola de mensajes', '消息队列'],
  ['infrastructure', 'infrastructure as code', 'iac', 'infraestructura', '基础设施'],
  ['cloud', 'nuage', 'nube', '云', 'क्लाउड'],
  ['architecture', 'architecture logicielle', 'software architecture', 'arquitectura', '架构', 'आर्किटेक्चर'],
  ['code ancien', 'vieux code', 'legacy', 'legacy code', 'moderniser', 'modernize', 'modernisation', 'migration', 'migrer', 'migrate', 'código heredado', '遗留代码', '迁移'],
  ['accessibilité', 'accessibility', 'accessible', 'wcag', 'a11y', 'accesibilidad', '无障碍', 'सुलभता'],
  ['chatbot', 'chatbots', 'bot', 'bots', 'agent conversationnel', 'voice agent', '聊天机器人', 'चैटबॉट'],
  ['notes de version', 'release notes', 'changelog', 'notas de la versión', '发布说明', '更新日志'],
  // Everyday life
  ['proofread', 'proofreading', 'spelling', 'typos', 'grammar', 'orthographe', 'faute d orthographe', 'fautes d orthographe', 'grammaire', 'corriger un texte', 'corriger mon texte', 'relire un texte', 'relire mon texte', 'copy editing', 'copy editor', 'corregir un texto', 'corregir mi texto', 'ortografía', 'faltas de ortografía', 'gramática', '校对', '错别字', '语法', '修改文章', 'वर्तनी', 'व्याकरण'],
  ['entretien', 'entretien d embauche', 'entretien de recrutement', 'job interview', 'interview', 'interviews', 'entrevista', 'entrevista de trabajo', '面试', 'इंटरव्यू', 'साक्षात्कार'],
  ['augmentation', 'augmentation de salaire', 'négocier mon salaire', 'négociation salariale', 'raise', 'pay raise', 'pay rise', 'salary negotiation', 'negotiate my salary', 'sueldo', 'aumento', 'aumento de sueldo', 'negociación salarial', '加薪', '薪资', 'वेतन', 'वेतन की बातचीत'],
  ['voyage', 'voyages', 'voyager', 'vacances', 'séjour', 'week end', 'travel', 'trip', 'trips', 'holiday', 'holidays', 'vacation', 'weekend', 'itinerary', 'viaje', 'viajes', 'viajar', 'vacaciones', 'itinerario', '旅行', '旅游', '行程', 'यात्रा', 'छुट्टियाँ'],
  ['valise', 'valises', 'bagage', 'bagages', 'suitcase', 'luggage', 'packing', 'packing list', 'packing checklist', 'maleta', 'maletas', 'equipaje', '行李', '打包', 'सामान'],
  ['repas', 'recette', 'recettes', 'cuisiner', 'cuisine', 'dîner', 'dîners', 'à manger', 'menu de la semaine', 'menus de la semaine', 'liste de courses', 'faire les courses', 'meal', 'meals', 'meal plan', 'recipe', 'recipes', 'cook', 'cooking', 'dinner', 'dinners', 'grocery', 'groceries', 'grocery list', 'shopping list', 'fridge', 'leftovers', 'les restes', 'des restes', 'frigo', 'nevera', '冰箱', 'फ़्रिज', 'comida', 'comidas', 'cena', 'cenas', 'receta', 'recetas', 'cocina', 'cocinar', 'cocino', 'lista de la compra', '食谱', '菜谱', '做饭', '做菜', '什么菜', '餐食', '菜单', '购物清单', 'खाना', 'भोजन', 'रेसिपी', 'पकाऊँ', 'पकाना'],
  ['cadeau', 'cadeaux', 'quoi acheter pour', 'quoi offrir', 'present for my', 'a present for', 'what to buy for', 'qué regalar', 'qué compro para', 'gift', 'gifts', 'birthday present', 'christmas present', 'regalo', 'regalos', '礼物', 'तोहफ़ा', 'तोहफ़े', 'उपहार'],
  ['discours', 'toast', 'éloge', 'parler en public', 'prise de parole', 'trac', 'public speaking', 'speech', 'speeches', 'wedding speech', 'stage fright', 'discurso', 'discursos', 'brindis', 'hablar en público', '演讲', '致辞', '祝词', 'भाषण'],
  ['langue', 'langues', 'langue étrangère', 'apprendre une langue', 'vocabulaire', 'vocabulary', 'vocabulario', '单词', 'शब्दावली', 'anglais', 'espagnol', 'italien', 'allemand', 'apprendre l anglais', 'apprendre l espagnol', 'apprendre l italien', 'apprendre l allemand', 'parler anglais', 'learn a language', 'learn languages', 'language learning', 'language tutor', 'learn english', 'learn spanish', 'learn french', 'learn german', 'learn italian', 'foreign language', 'idioma', 'idiomas', 'aprender un idioma', 'aprender inglés', 'aprender francés', '外语', '学习外语', '学外语', '学英语', '学习英语', 'भाषा', 'भाषा सीखें', 'अंग्रेज़ी सीखना', 'अंग्रेज़ी सीखें'],
  ['habitude', 'habitudes', 'routine matinale', 'procrastiner', 'procrastination', 'arrêter de fumer', 'habit', 'habits', 'morning routine', 'procrastinate', 'procrastinating', 'hábito', 'hábitos', 'procrastinar', '习惯', '拖延', 'आदत', 'आदतें'],
  ['argent', 'épargne', 'épargner', 'économiser', 'économies', 'dette', 'dettes', 'money', 'save money', 'saving money', 'savings', 'debt', 'debts', 'pay off', 'household budget', 'dépenser moins', 'mes dépenses', 'spend less', 'spending less', 'monthly expenses', 'my expenses', 'cut down my expenses', 'cut down my monthly expenses', 'cut my expenses', 'réduire mes dépenses', 'gastar menos', 'mis gastos', 'dinero', 'ahorrar', 'ahorro', 'ahorros', 'deuda', 'deudas', '省钱', '存钱', '储蓄', '还债', 'पैसा', 'पैसे', 'बचत', 'क़र्ज़'],
  ['expliquer', 'explique', 'explique moi', 'comprendre', 'explain', 'explain simply', 'understand', 'explicar', 'explícame', 'entender', '解释', '弄懂', 'समझाओ', 'समझाना', 'समझना'],
  ['livre', 'livres', 'résumer un livre', 'books', 'book summary', 'summarize a book', 'summarise a book', 'libro', 'libros', 'resumir un libro', '书籍', '总结书', '读书', 'किताब', 'किताबें', 'पुस्तक'],
  ['fête', 'fêtes', 'mariage', 'anniversaire', 'organiser un événement', 'organiser une fête', 'party', 'wedding', 'birthday', 'birthday party', 'event planning', 'plan an event', 'fiesta', 'fiestas', 'boda', 'cumpleaños', 'organizar un evento', '聚会', '婚礼', '生日', 'पार्टी', 'शादी', 'जन्मदिन'],
  ['réviser', 'révisions', 'bac', 'devoirs', 'homework', 'exam preparation', 'prepare for an exam', 'repasar', 'deberes', '复习', '作业', 'होमवर्क', 'examen', 'exam', '考试', 'परीक्षा'],
  ['conversation difficile', 'conversations difficiles', 'conversation délicate', 'conflit au travail', 'parler à mon chef', 'parler à mon patron', 'difficult conversation', 'difficult conversations', 'workplace conflict', 'talk to my boss', 'conversación difícil', 'conflicto en el trabajo', 'hablar con mi jefe', '艰难对话', '职场冲突', 'कठिन बातचीत'],
  ['décision', 'décisions', 'choisir', 'decision', 'decisions', 'choose', 'decisión', 'decisiones', 'decidir', 'elegir', '决策', '决定', 'निर्णय', 'फ़ैसला'],
  ['désinformation', 'rumeur', 'rumeurs', 'rumor', 'rumour', 'rumors', 'bulo', 'fausse information', 'fausses informations', 'fake news', 'misinformation', 'disinformation', 'is this true', 'is it true', 'desinformación', 'noticias falsas', '假新闻', '谣言', 'फ़र्ज़ी ख़बर'],
  ['bail', 'contrat de location', 'lease', 'rental agreement', 'tenancy agreement', 'contrato de alquiler', 'contrat', 'contract', 'contrato', '租房合同', 'किराया समझौता'],
  ['prompt', 'prompts', 'prompt engineering', 'parler à l ia', 'parler à une ia', 'talk to ai', 'consigne', 'instrucción para la ia', '提示词', 'प्रॉम्प्ट'],
  // At home: selling, buying, kind words, children, plants, bills, family
  ['enfant', 'enfants', 'ma fille', 'mon fils', 'child', 'children', 'kid', 'kids', 'daughter', 'my son', 'niño', 'niña', 'niños', 'niñas', 'hijo', 'hija', 'hijos', 'hijas', '孩子', '儿子', '女儿', 'बच्चा', 'बच्चे', 'बच्चों', 'बेटी', 'बेटे'],
  ['histoire du soir', 'histoires du soir', 'histoire pour enfant', 'histoire pour enfants', 'histoire pour endormir', 'raconter une histoire', 'conte', 'contes', 'bedtime story', 'bedtime stories', 'story for my', 'stories for kids', 'tell a story', 'cuento', 'cuentos', 'cuento para dormir', '讲故事', '睡前故事', 'सोने से पहले की कहानी', 'बच्चों के लिए कहानी'],
  ['vendre mon', 'vendre ma', 'vendre mes', 'vendre un', 'je vends', 'vente d occasion', 'd occasion', 'petite annonce', 'petites annonces', 'leboncoin', 'vinted', 'ebay', 'sell my', 'sell an old', 'selling my', 'selling', 'second hand', 'secondhand', 'used item', 'classified ad', 'vender mi', 'vender mis', 'vendo', 'segunda mano', '二手', '卖掉', 'पुराना सामान'],
  ['voiture', 'voitures', 'car', 'cars', 'coche', 'coches', '汽车', '旧车', 'कार'],
  ['acheter', 'achat', 'achats', 'buy', 'buying', 'comprar', 'compro', 'compra', '购买', '买', 'ख़रीदना', 'ख़रीदने'],
  ['électroménager', 'lave linge', 'machine à laver', 'lave vaisselle', 'réfrigérateur', 'aspirateur', 'appliance', 'appliances', 'washing machine', 'dishwasher', 'fridge', 'vacuum cleaner', 'electrodoméstico', 'electrodomésticos', 'lavadora', 'lavavajillas', 'aspiradora', '洗衣机', '家电', '冰箱', 'वॉशिंग मशीन'],
  ['choisir un téléphone', 'quel téléphone', 'nouveau téléphone', 'choose a phone', 'which phone', 'new phone', 'smartphone', 'smartphones', 'elegir un teléfono', 'qué móvil', 'móvil nuevo', '挑选手机', '买手机', 'फ़ोन चुनना'],
  ['carte d anniversaire', 'message d anniversaire', 'souhaiter un anniversaire', 'birthday card', 'birthday message', 'birthday wishes', 'tarjeta de cumpleaños', 'mensaje de cumpleaños', '生日贺卡', '生日祝福', 'जन्मदिन का संदेश'],
  ['condoléances', 'condolence', 'condolences', 'message de condoléances', 'lettre de condoléances', 'condolence message', 'message of condolence', 'mensaje de pésame', 'sympathy card', 'pésame', '慰问', 'शोक'],
  ['félicitations', 'féliciter', 'message de félicitations', 'mot de félicitations', 'congratulations message', 'congratulation message', 'mensaje de felicitación', 'congratulations', 'congratulate', 'felicitaciones', 'felicitar', '祝贺', 'बधाई'],
  ['naissance', 'faire part', 'faire part de naissance', 'birth', 'newborn', 'nacimiento', '新生儿'],
  ['remerciement', 'remerciements', 'remercier', 'carte de remerciement', 'thank you', 'thank you note', 'thank you message', 'message de remerciement', 'mot de remerciement', 'mensaje de agradecimiento', 'thank you card', 'agradecimiento', 'agradecer', '感谢信', '感谢', 'धन्यवाद'],
  ['poème', 'poèmes', 'poésie', 'poem', 'poems', 'poetry', 'poema', 'poemas', '诗', '诗歌', 'कविता'],
  ['éloge funèbre', 'hommage', 'enterrement', 'obsèques', 'funérailles', 'eulogy', 'funeral', 'funeral speech', 'palabras de despedida', 'funeral de', '悼词', 'श्रद्धांजलि'],
  ['jardin', 'jardiner', 'jardinage', 'potager', 'balcon', 'plante', 'plantes', 'planter', 'semer', 'fleurs', 'garden', 'gardening', 'vegetable garden', 'vegetables to grow', 'grow vegetables', 'balcony', 'plant', 'plants', 'planting', 'flowers', 'jardín', 'huerto', 'balcón', 'planta', 'plantas', 'plantar', 'sembrar', 'flores', '花园', '菜园', '阳台', '植物', '种花', '种菜', 'बग़ीचा', 'बग़ीचे', 'बालकनी', 'पौधा', 'पौधे'],
  ['facture d électricité', 'facture de gaz', 'facture d eau', 'facture de téléphone', 'facture d énergie', 'facture internet', 'electricity bill', 'energy bill', 'power bill', 'gas bill', 'water bill', 'phone bill', 'internet bill', 'factura de la luz', 'factura del agua', 'factura del gas', 'factura del teléfono', '电费', '水费', '话费', '燃气费', 'बिजली का बिल', 'पानी का बिल'],
  ['histoire de ma famille', 'histoire de sa famille', 'histoire de famille', 'histoire familiale', 'généalogie', 'arbre généalogique', 'souvenirs', 'mes grands parents', 'grand mère', 'grand père', 'family history', 'family story', 'family tree', 'genealogy', 'memoir', 'memories of my', 'my grandmother', 'my grandfather', 'my grandparents', 'historia de mi familia', 'historia de tu familia', 'árbol genealógico', 'recuerdos', 'abuela', 'abuelo', 'abuelos', '家族', '爷爷', '奶奶', '家谱', 'दादी', 'दादा', 'परिवार की कहानी'],
  ['déménagement', 'déménager', 'déménage', 'déménageur', 'déménageurs', 'house move', 'moving house', 'move house', 'moving to a new', 'i am moving', 'i m moving', 'we are moving', 'we re moving', 'movers', 'mudanza', 'mudanzas', 'mudarme', 'me mudo', 'nos mudamos', '搬家', 'घर बदलना', 'घर बदलने'],
  // What the catalog is about
  ['créer', 'création', 'create', 'creator', 'crear', '创建', 'बनाना'],
  ['compétence', 'compétences', 'skill', 'skills', 'habilidad', 'habilidades', '技能', 'स्किल'],
  ['agent', 'agents', 'subagent', 'assistant', 'agente', 'agentes', '智能体', 'एजेंट'],
  // Paperwork, rights, home and homework
  ['arnaque', 'arnaques', 'escroquerie', 'hameçonnage', 'scam', 'scams', 'fraud', 'phishing', 'smishing', 'fake shop', 'fake store', 'weird text message', 'weird message', 'trust this website', 'trust this site', 'site fiable', 'vente fiable', 'boutique fiable', 'estafa', 'estafas', 'timo', '诈骗', '钓鱼', '骗局', 'धोखाधड़ी', 'ठगी'],
  ['réclamation', 'réclamations', 'plainte', 'se plaindre', 'mise en demeure', 'complaint', 'complaints', 'complain', 'queja', 'quejas', 'reclamación', 'reclamaciones', '投诉', 'शिकायत'],
  ['remboursement', 'remboursements', 'rembourser', 'refund', 'refunds', 'money back', 'chargeback', 'chargebacks', 'dispute a charge', 'contester un paiement', 'reembolso', 'devolución', '退款', 'रिफंड', 'पैसे वापस'],
  ['résilier', 'résiliation', 'cancel a subscription', 'cancel a contract', 'darme de baja', 'darse de baja', 'dar de baja', '取消订阅'],
  ['impayé', 'impayés', 'impayée', 'impayées', 'ne paie pas', 'recouvrement', 'late payment', 'late payments', 'late invoice', 'overdue', 'unpaid', 'impago', 'impagos', 'factura atrasada', '逾期', '催款', 'बकाया'],
  ['fiche de paie', 'bulletin de paie', 'bulletin de salaire', 'payslip', 'payslips', 'pay slip', 'pay stub', 'paystub', 'nómina', '工资单', 'वेतन पर्ची'],
  ['sans gluten', 'sans lait', 'sans œufs', 'gluten free', 'dairy free', 'dairy', 'no eggs', 'vegan', 'vegetarian', 'végan', 'végétarien', 'végétarienne', 'sin gluten', 'sin lácteos', 'vegano', 'vegetariano', '素食', 'शाकाहारी'],
  ['désencombrer', 'désencombrement', 'rangement', 'ranger ma maison', 'ranger la maison', 'trier mes affaires', 'declutter', 'decluttering', 'tidy', 'tidying', 'ordenar la casa', 'vaciar la casa', '整理房间'],
  ['devoirs', 'homework', 'deberes', '作业', 'होमवर्क'],
  ['fiches de révision', 'fiche de révision', 'flashcards', 'flashcard', 'flash cards', 'anki', 'tarjetas de estudio', '记忆卡片', 'फ्लैशकार्ड'],
];
// A product of a group: someone who names it wants that one, and the rest of the group only failing that.
const PRODUCTS = new Set(
  ['gmail', 'outlook', 'google calendar', 'google drive', 'onedrive', 'sharepoint', 'dropbox'].concat([
    'linkedin',
    'instagram',
    'facebook',
    'tiktok',
    'stripe',
  ]),
);
// Two needs that make a third when asked together, in any language: "rapport de réunion", "बैठक का सारांश".
const TOGETHER: Array<[string, string, string]> = [
  ['reunion', 'resumer', 'compte rendu'],
  ['reunion', 'rapport', 'compte rendu'],
  ['reunion', 'notes', 'compte rendu'],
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
  if (found.length > 0) return found;
  // Most Chinese words have two characters: an unknown run of four or six is read two by two.
  return word.length > 2 && word.length % 2 === 0 ? word.match(/../gu)! : [word];
}

/** A word or a phrase of the request. */
export interface Term {
  word: string;
  /** Says how rather than what: it helps to rank, and a package may do without it. */
  minor?: boolean;
  /** The name of a product: its synonyms count for little. */
  product?: boolean;
  /** Words and phrases that mean the same, in every language. */
  synonyms: string[];
  /** Beginning shared by the forms of a long word ("résumer", "résumé"). */
  stem?: string;
}

/** The singular of a word asked in the plural ("prompts", "stories"), or undefined: "css", "bonus" and "analysis" are none. */
export function singular(word: string): string | undefined {
  if (!/^[a-z]{4,}s$/.test(word) || /(?:ss|us|is)$/.test(word)) return undefined;
  return word.length > 5 && word.endsWith('ies') ? `${word.slice(0, -3)}y` : word.slice(0, -1);
}

/** A request, read: the whole of it (a package of that very name comes first) and its words. */
export interface Query {
  whole: string;
  terms: Term[];
  /** Every single word that the request stands for. */
  forms: Set<string>;
}

// "my resume" is a CV; "résumé" with its accents is a summary, and so is "resume" before an article ("resume
// este documento").
const RESUME =
  /(?<!\p{L})resume(?!\p{L})(?! (?:un|une|le|la|les|l|ce|cet|cette|ces|mon|ma|mes|de|du|des|moi|el|los|las|una|este|esta|mi|mis)(?!\p{L}))/giu;

export function parseQuery(q: string): Query {
  const whole = normalize(q.replace(RESUME, 'cv'));
  let rest = ` ${whole} `;
  const found: string[] = [];
  for (const phrase of PHRASES) {
    if (!rest.includes(` ${phrase} `)) continue;
    found.push(phrase);
    rest = rest.split(` ${phrase} `).join('  ');
  }
  const all = [...new Set([...found, ...rest.split(' ').filter(Boolean).flatMap(splitCjk)])];
  const meaningful = all.filter((w) => !SMALL.has(w));
  let precise = meaningful.filter((w) => !GENERIC.has(w));
  for (const [a, b, both] of TOGETHER) {
    const means = (need: string) => (w: string) => w === need || (SYNONYMS.get(w)?.has(need) ?? false);
    const pair = [precise.find(means(a)), precise.find(means(b))];
    if (pair[0] && pair[1] && pair[0] !== pair[1])
      precise = [both, ...precise.filter((w) => !pair.includes(w))];
  }
  const kept = precise.length > 0 ? precise : meaningful.length > 0 ? meaningful : all;
  const subject = kept.some((w) => !MINOR.has(w));
  const forms = kept.flatMap((w) => [...w.split(' '), ...(SYNONYMS.get(w) ?? [])]);
  return {
    whole,
    forms: new Set(forms),
    terms: kept.map((word) => ({
      word,
      synonyms: [...(SYNONYMS.get(word) ?? [])],
      ...(PRODUCTS.has(word) ? { product: true } : {}),
      ...(subject && MINOR.has(word) ? { minor: true } : {}),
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
  /** Words of the request found, without the minor ones. */
  matched: number;
  score: number;
  /** What each word of the request brings to the score, 0 when it is not found. */
  worth: number[];
  /** The package of that very name. */
  exact: boolean;
  /** Made for a product that the request does not name. */
  elsewhere: boolean;
  /** Its name says more than what is asked: "sql-code-review" for "code review". */
  narrower: boolean;
}

/** A normalized text put between spaces, with its words: most forms are looked for without reading it. */
interface ReadyText {
  text: string;
  words: Set<string>;
}

// Worth of each place, for the word itself.
const PLACES = { name: 90, titles: 90, tags: 30, parts: 35, text: 20, examples: 15 };
type Place = keyof typeof PLACES;
const PLACE_NAMES = Object.keys(PLACES) as Place[];
const NAME = PLACE_NAMES.indexOf('name');
/** Added for each word of the request found: matching more of the need wins over matching one word well. */
const PER_WORD = 60;
const PASSING = 0.75;

/** A package ready to be searched: its texts normalized, once for all the requests. */
export interface ReadyDoc {
  places: Record<Place, ReadyText>;
  name: string;
  nameLength: number;
  /** Names of products in its titles ("Azure", "BigQuery"). */
  products: string[];
}

// Said the same in every language without being the name of a product.
const NOT_PRODUCTS = new Set(
  words('mcp api ai ci kyc tdd app apps for com pull sdk native mac windows java python react'),
);
// Products that the groups above name too.
const ALSO_PRODUCTS = new Set([...PRODUCTS, 'postgresql', 'github']);
/** The names of products are the Latin words that a title keeps in all the languages. */
function productsOf(titles: string[]): string[] {
  if (titles.length < 3) return [];
  const [first, ...others] = titles.map((t) => new Set(words(t)));
  return [...first!].filter(
    (w) =>
      /^[a-z][a-z0-9]+$/.test(w) &&
      !NOT_PRODUCTS.has(w) &&
      (!SYNONYMS.has(w) || ALSO_PRODUCTS.has(w)) &&
      others.every((o) => o.has(w)),
  );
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
    products: productsOf(doc.titles ?? []),
  };
}

/**
 * Where each word of the catalog is. A request is looked up here instead of being compared with every
 * text: the longest one takes a few milliseconds, whatever is written in it.
 *
 * A place of a package is a number: `package * PLACE_NAMES.length + place`.
 */
export class SearchIndex {
  readonly #texts: string[];
  readonly #places = new Map<string, number[]>();
  /** Every word, in order: those with the same beginning follow each other. */
  readonly #words: string[];
  /** Chinese is looked for inside the words: places of each character, and of each two in a row. */
  readonly #characters = new Map<string, number[]>();
  /** Words that a typing mistake can be corrected into, by first letter. */
  readonly #corrections = new Map<string, string[]>();

  constructor(readonly docs: ReadyDoc[]) {
    const add = (all: Map<string, number[]>, key: string, at: number): void => {
      const places = all.get(key);
      if (!places) all.set(key, [at]);
      else if (places.at(-1) !== at) places.push(at);
    };
    this.#texts = docs.flatMap((d) => PLACE_NAMES.map((place) => d.places[place].text));
    docs.forEach((d, i) =>
      PLACE_NAMES.forEach((place, j) => {
        const at = i * PLACE_NAMES.length + j;
        for (const word of d.places[place].words) {
          add(this.#places, word, at);
          if (!CJK.test(word)) continue;
          for (let k = 0; k < word.length; k++) {
            if (!CJK.test(word[k]!)) continue;
            add(this.#characters, word[k]!, at);
            if (k + 1 < word.length) add(this.#characters, word.slice(k, k + 2), at);
          }
        }
      }),
    );
    this.#words = [...this.#places.keys()].sort();
    for (const word of new Set([...LATIN_WORDS, ...docs.flatMap((d) => d.name.split(' '))])) {
      // A short word loses more of itself with one letter: only a longer one is close to it ("exel").
      if (word.length < 5 || !LATIN.test(word)) continue;
      const same = this.#corrections.get(word[0]!);
      if (same) same.push(word);
      else this.#corrections.set(word[0]!, [word]);
    }
  }

  /** The words of the catalog that begin so. */
  *#beginning(form: string): Generator<string> {
    let [low, high] = [0, this.#words.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.#words[middle]! < form) low = middle + 1;
      else high = middle;
    }
    for (; this.#words[low]?.startsWith(form); low++) yield this.#words[low]!;
  }

  has(beginning: string): boolean {
    return !this.#beginning(beginning).next().done;
  }

  corrections(letter: string): readonly string[] {
    return this.#corrections.get(letter) ?? [];
  }

  /** Raises to `worth` the places where one of the words of the catalog begins so. */
  begins(form: string, worth: number, into: Float64Array): void {
    for (const word of this.#beginning(form)) this.#raise(this.#places.get(word), worth, into);
  }

  /**
   * How well a form is found in each place: as a word of its own (1), in the plural (0.97), as the
   * beginning of a word (0.7, when `begins` is asked). Places that already have more keep it.
   */
  find(form: string, begins: boolean, times: number, into: Float64Array): void {
    if (CJK.test(form)) {
      const known = /[\u3400-\u9fff][^ ]?/.exec(form)![0];
      const near = this.#characters.get(known) ?? [];
      this.#raise(form === known ? near : near.filter((at) => this.#texts[at]!.includes(form)), times, into);
      return;
    }
    const space = form.indexOf(' ');
    if (space < 0) {
      this.#raise(this.#places.get(form), times, into);
      // Plurals of short words; the beginning of longer ones.
      if (form.length >= 3)
        for (const plural of [`${form}s`, `${form}es`])
          this.#raise(this.#places.get(plural), 0.97 * times, into);
      if (begins && form.length >= 5) this.begins(form, 0.7 * times, into);
      return;
    }
    for (const at of this.#places.get(form.slice(0, space)) ?? []) {
      const text = this.#texts[at]!;
      if (!text.includes(` ${form}`)) continue;
      const worth = text.includes(` ${form} `)
        ? 1
        : text.includes(` ${form}s `) || text.includes(` ${form}es `)
          ? 0.97
          : begins && form.length >= 5
            ? 0.7
            : 0;
      into[at] = Math.max(into[at]!, worth * times);
    }
  }

  #raise(places: readonly number[] | undefined, worth: number, into: Float64Array): void {
    for (const at of places ?? []) if (into[at]! < worth) into[at] = worth;
  }
}

/** How many letters to change, add, drop or swap to go from one word to the other; `max + 1` beyond `max`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        next[j] = Math.min(next[j]!, before[j - 2]! + 1);
    }
    if (Math.min(...next) > max) return max + 1;
    before = row;
    row = next;
  }
  return row[b.length]!;
}

const sorted = (word: string): string => [...word].sort().join('');
const LATIN = /^[a-z]+$/;
const LATIN_WORDS = [...new Set([...SYNONYMS.keys(), ...GENERIC])].filter((w) => LATIN.test(w));

/**
 * The request with its typing mistakes corrected ("powerpint", "kubernets"), or undefined when there is
 * none. A word is corrected only when no package has it: the closest known word, one letter away, or
 * two in a long word, and starting with the same letter.
 */
export function correct(q: string, index: SearchIndex): string | undefined {
  let changed = false;
  const fixed = words(q).map((word) => {
    if (word.length < 4 || !LATIN.test(word)) return word;
    if (SMALL.has(word) || GENERIC.has(word) || SYNONYMS.has(word) || index.has(word)) return word;
    const max = word.length < 8 ? 1 : 2;
    let best: { word: string; far: number } | undefined;
    for (const known of index.corrections(word[0]!)) {
      const far = distance(word, known, best ? best.far - 1 : max);
      if (far > max || (best && far >= best.far)) continue;
      // In a short word, another letter makes another word: "wrike" is not "write".
      if (word.length < 6 && word.length === known.length && sorted(word) !== sorted(known)) continue;
      best = { word: known, far };
    }
    if (!best) return word;
    changed = true;
    return best.word;
  });
  return changed ? fixed.join(' ') : undefined;
}

/** A match for a product that the request does not name is worth a little less than one for everybody. */
const ELSEWHERE = 0.85;
const NARROWER = 0.95;
const total = (m: Omit<Match, 'score' | 'matched'>, weights?: number[]): number =>
  m.worth.reduce((sum, w, i) => sum + w * (weights?.[i] ?? 1), 0) *
    (m.elsewhere ? ELSEWHERE : 1) *
    (m.narrower ? NARROWER : 1) +
  (m.exact ? 1000 : 0);

/**
 * Where the words of the request appear in each package, in the order of the index. The word itself
 * counts more than a synonym, the best place counts in full and the others a little.
 */
export function matchAll(index: SearchIndex, query: Query): Match[] {
  const { docs } = index;
  const size = PLACE_NAMES.length;
  const worths = query.terms.map(({ word, synonyms, stem, product, minor }) => {
    const found = new Float64Array(docs.length * size);
    index.find(word, true, 1, found);
    const one = singular(word);
    if (one) index.find(one, false, 0.97, found);
    // A part of a name as typed: "script" in typescript-mcp-expert.
    if (word.length >= 3)
      docs.forEach(({ places }, i) => {
        const at = i * size + NAME;
        const { text } = places.name;
        if (found[at] === 0)
          found[at] = text.includes(` ${word}`) ? 0.6 : word.length >= 5 && text.includes(word) ? 0.3 : 0;
      });
    if (stem) index.begins(stem, 0.6, found);
    for (const s of synonyms) index.find(s, false, product ? 0.2 : 0.6, found);
    return docs.map(({ nameLength }, i) => {
      let [best, sum] = [0, 0];
      PLACE_NAMES.forEach((place, j) => {
        // A name about this only: "code-review" before "sql-code-review".
        const w = found[i * size + j]! * (place === 'name' ? 0.8 + 0.2 / nameLength : 1) * PLACES[place];
        best = Math.max(best, w);
        sum += w;
      });
      if (best === 0) return 0;
      // A word only met in passing says less than one of the name or the title.
      const passing = PASSING + (1 - PASSING) * Math.min(1, best / PLACES.name);
      const value = PER_WORD * passing + best + 0.2 * (sum - best);
      return minor ? value / 2 : value;
    });
  });
  return docs.map(({ name, nameLength, products }, i) => {
    const worth = worths.map((w) => w[i]!);
    const asked = name.split(' ').filter((w) => query.forms.has(w)).length;
    const match = {
      worth,
      narrower: asked > 0 && asked < nameLength,
      exact: name === query.whole,
      elsewhere: products.length > 0 && !products.some((p) => ` ${query.whole} `.includes(` ${p} `)),
    };
    const matched = worth.filter((w, j) => w > 0 && !query.terms[j]!.minor).length;
    return { ...match, matched, score: total(match) };
  });
}

/**
 * The scores once all the packages are read: a word of the request that few of them have says more
 * about the need than one found everywhere ("scraping" more than "web").
 */
export function weigh(matches: Match[], query: Query, packages: number): void {
  if (query.terms.length < 2) return;
  const weights = query.terms.map((_, i) => {
    const having = matches.filter((m) => m.worth[i]! > 0).length;
    return 0.6 + (0.8 * Math.log(packages / Math.max(1, having))) / Math.log(Math.max(2, packages));
  });
  for (const m of matches) m.score = total(m, weights);
}

/** How many words of the request a package should have. */
const needed = (query: Query): number => query.terms.filter((t) => !t.minor).length;

/**
 * Which matches are kept, given all of them. Those that do most of what is asked stay, with those
 * that do a part of it just as well; the others are left out ("répondre à un client" is not about
 * every package that names a client). Nothing is kept when no package has half of the words.
 */
export function keeper(matches: Match[], query: Query): (m: Match) => boolean {
  const most = Math.max(0, ...matches.map((m) => m.matched));
  const half = Math.max(1, Math.ceil(needed(query) / 2));
  const top = Math.max(0, ...matches.map((m) => m.score));
  return (m) => m.matched >= half && (m.matched === most || m.score >= 0.85 * top);
}

/** The catalog answers only a part of the request: some of its words are found nowhere together. */
export function isPartial(matches: Match[], query: Query): boolean {
  return query.terms.length > 0 && Math.max(0, ...matches.map((m) => m.matched)) < needed(query);
}
