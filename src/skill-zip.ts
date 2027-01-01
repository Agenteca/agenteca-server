import { splitFrontmatter } from '@agenteca/core';
import { crc32, deflateRawSync } from 'node:zlib';
import { z } from '@hono/zod-openapi';
import type { Db, FileRow, PackageRow, VersionRow } from './db.js';
import { repositoryOf } from './repository.js';
import { unpackText } from './texts.js';

/**
 * Applications where a person adds a skill by hand, as a ZIP file, and where no program can write:
 * the Claude app (web, desktop) and the Gemini app. This is not for the assistants that `ahub` writes to.
 */
export const ChatAppSchema = z.enum(['claude-app', 'gemini-app']).openapi('ChatApp', {
  description: 'An application that takes a skill as a ZIP file: the Claude app, or the Gemini app.',
});
export type ChatApp = z.infer<typeof ChatAppSchema>;

/** Beyond, adding them one by one is no longer reasonable: the package goes by the app or `ahub`. */
export const MAX_SKILLS = 5;
/** Far below the 100 MB of Gemini; Claude does not say its limit. */
const MAX_BYTES = 10 * 1024 * 1024;
/** Licenses that let anyone hand out a copy. Without one of them, the author's repository is the only source. */
const OPEN =
  /^(?:MIT|MIT-0|ISC|0BSD|Apache-2\.0|BSD-[23]-Clause|MPL-2\.0|Unlicense|CC0-1\.0|CC-BY(?:-SA)?-4\.0|(?:A|L)?GPL-[23]\.\d(?:-only|-or-later)?)$/;
/** Front matter of the Agent Skills specification, and `dependencies`, which the help of Claude adds. */
const FIELDS = new Set(
  'name description license compatibility metadata allowed-tools dependencies'.split(' '),
);
/** Files that the help of Gemini says it takes. */
const GEMINI_FILES = new Set(
  'docx pdf rtf tex log md rst txt markdown odt csv ods xlsx odp pptx jpg png svg gif heic ico jpeg tif webp py sh ipynb js css html htm json toml xml yaml yml'.split(
    ' ',
  ),
);

interface SkillFile {
  path: string;
  text: string;
}
interface Summary {
  skills?: Array<{ name: string; files: string[] }>;
  [kind: string]: unknown;
}
type StoredFile = FileRow & { content: Buffer | null };

const LEGAL = /^(?:licen[cs]e|notice|copying)$/i;
const extension = (file: string): string | undefined => /[^/]\.([a-z0-9]+)$/i.exec(file)?.[1]?.toLowerCase();

/** Why a skill cannot be added to an application, or nothing when it follows its written rules. */
function refusal(app: ChatApp, name: string, files: SkillFile[]): string | undefined {
  const main = files.find((f) => f.path === 'SKILL.md');
  if (!main) return 'it has no SKILL.md';
  const { frontmatter, error } = splitFrontmatter(main.text, 'SKILL.md');
  if (!frontmatter) return `its front matter cannot be read${error ? `: ${error}` : ''}`;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64 || frontmatter.name !== name)
    return 'its name is not made of lowercase letters, digits and single hyphens';
  const description = frontmatter.description;
  if (typeof description !== 'string' || !description.trim() || description.length > 1024)
    return 'its description is missing or longer than 1024 characters';
  if (app === 'claude-app') {
    if (/[<>]/.test(description)) return 'its description holds < or >';
    if (/claude|anthropic/.test(name)) return 'its name is reserved';
    const other = Object.keys(frontmatter).find((k) => !FIELDS.has(k));
    if (other) return `its front matter holds "${other}", which the specification does not define`;
    return undefined;
  }
  const file = files.find((f) => {
    const ext = extension(f.path);
    return ext === undefined ? !LEGAL.test(f.path.split('/').pop()!) : !GEMINI_FILES.has(ext);
  });
  return file && `Gemini does not take the file ${file.path}`;
}

/** The skills of a version with the text of their files, or why they cannot be handed out. */
function skillsOf(db: Db, pkg: PackageRow, v: VersionRow): Map<string, SkillFile[]> | string {
  const summary = JSON.parse(v.summary) as Summary;
  const skills = summary.skills ?? [];
  if (v.scan_blocked === 1) return 'the security scan blocks this version';
  if (pkg.status !== 'published') return 'the package is not published';
  if (!pkg.license || !OPEN.test(pkg.license)) return 'no license that lets anyone hand out a copy was found';
  if (skills.length === 0) return 'it holds no skill';
  if (skills.length > MAX_SKILLS) return `it holds more than ${MAX_SKILLS} skills`;
  for (const kind of ['agents', 'commands', 'instructions', 'hooks', 'workflows', 'mcpServers'])
    if (Array.isArray(summary[kind]) && summary[kind].length > 0) return `it also holds ${kind}`;
  const stored = db
    .prepare(
      'SELECT f.*, t.content FROM package_files f LEFT JOIN file_texts t ON t.id = f.text_id WHERE f.version_id = ?',
    )
    .all(v.id) as StoredFile[];
  const byPath = new Map(stored.map((f) => [f.path, f]));
  if (stored.reduce((sum, f) => sum + f.size, 0) > MAX_BYTES) return 'its files are too large';
  const found = new Map<string, SkillFile[]>();
  for (const skill of skills) {
    // The folder of a skill depends on the layout of the package: it is the one that holds all its files.
    const folder = stored
      .filter((f) => /(?:^|\/)SKILL\.md$/.test(f.path))
      .map((f) => f.path.slice(0, -'SKILL.md'.length))
      .filter((dir) => skill.files.every((f) => byPath.has(dir + f)))
      .find((dir) => {
        const main = unpackText(byPath.get(`${dir}SKILL.md`)!.content);
        return main !== null && splitFrontmatter(main, 'SKILL.md').frontmatter?.name === skill.name;
      });
    if (folder === undefined) return `the folder of the skill ${skill.name} was not found`;
    const files: SkillFile[] = [];
    for (const relative of skill.files) {
      const file = byPath.get(folder + relative)!;
      const text = unpackText(file.content);
      // A binary file, or one whose text is not exactly what the author published.
      if (text === null || Buffer.byteLength(text) !== file.size)
        return `the catalog does not keep the file ${relative}`;
      files.push({ path: relative, text });
    }
    found.set(skill.name, files);
  }
  return found;
}

/** Why this version cannot be added to an application, or nothing when it can. */
export function chatAppRefusal(db: Db, pkg: PackageRow, v: VersionRow, app: ChatApp): string | undefined {
  const skills = skillsOf(db, pkg, v);
  if (typeof skills === 'string') return skills;
  for (const [name, files] of skills) {
    const why = refusal(app, name, files);
    if (why) return `${name}: ${why}`;
  }
  return undefined;
}

/** The applications chosen for a package, as far as this version still follows their rules. */
export function chatAppsOf(
  db: Db,
  pkg: PackageRow,
  v: VersionRow,
): Array<{ app: ChatApp; skills: string[] }> {
  const chosen = JSON.parse(pkg.chat_apps) as ChatApp[];
  if (chosen.length === 0) return [];
  const names = ((JSON.parse(v.summary) as Summary).skills ?? []).map((s) => s.name);
  return chosen
    .filter((app) => chatAppRefusal(db, pkg, v, app) === undefined)
    .map((app) => ({ app, skills: names }));
}

/**
 * The ZIP file of one skill: its files as the author published them, and `SOURCE.txt`, which says where
 * they come from. Claude wants them in a folder named like the skill, Gemini at the top of the archive.
 */
export function skillZip(
  db: Db,
  pkg: PackageRow,
  v: VersionRow,
  app: ChatApp,
  skill: string,
  page: string | undefined,
): Buffer | undefined {
  if (!chatAppsOf(db, pkg, v).some((a) => a.app === app && a.skills.includes(skill))) return undefined;
  const skills = skillsOf(db, pkg, v);
  const files = typeof skills === 'string' ? undefined : skills.get(skill);
  if (!files) return undefined;
  const folder = app === 'claude-app' ? `${skill}/` : '';
  const at = repositoryOf(pkg.source, 'github.com');
  const source = [
    `${skill}, copied without any change from its author's repository.`,
    '',
    `Repository: ${at ? `https://github.com/${at.owner}/${at.repo}` : pkg.source}`,
    `Version: ${v.version}${v.commit_sha ? ` (commit ${v.commit_sha})` : ''}`,
    `License: ${pkg.license}`,
    ...(page ? [`Page: ${page}`] : []),
    '',
  ].join('\n');
  const entries = files.map((f) => ({
    // Gemini takes no file without an extension.
    path: app === 'gemini-app' && extension(f.path) === undefined ? `${f.path}.txt` : f.path,
    text: f.text,
  }));
  if (!entries.some((f) => f.path.toLowerCase() === 'source.txt'))
    entries.push({ path: 'SOURCE.txt', text: source });
  return zip(entries.map((f) => ({ name: folder + f.path, data: Buffer.from(f.text, 'utf8') })));
}

/** A ZIP archive (PKWARE 6.3, without ZIP64): a few text files. The same content always gives the same bytes. */
export function zip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of files) {
    const path = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed
    common.writeUInt16LE(0x0800, 2); // names in UTF-8
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(0, 6); // 00:00
    common.writeUInt16LE(0x21, 8); // 1 January 1980, the first date the format knows
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, path, packed]);
    const tail = Buffer.alloc(14);
    // A script keeps the right to run.
    const mode = /\.sh$/i.test(name) || data.subarray(0, 2).toString() === '#!' ? 0o100755 : 0o100644;
    tail.writeUInt32LE((mode << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 3]), common, tail, path]));
    parts.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}
