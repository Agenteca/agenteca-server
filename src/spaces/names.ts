import { randomBytes } from 'node:crypto';

/** Address of a space: its name, then a few characters so that no one learns which names exist. */
export function newSlug(name: string): string {
  const words = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `${words || 'space'}-${randomBytes(4).toString('hex')}`;
}
