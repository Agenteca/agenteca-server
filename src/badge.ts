// Badge of a package, for the README of its repository: "Agenteca | 16 tools · ★ 4.5".
// Same look as the common "flat" badges, so that it sits well next to them. Pure SVG, no font
// to load: the widths come from the metrics of Verdana 11 px, which the badge asks for.

/** Approximate advance widths of Verdana 11 px, in pixels (the badges of shields.io use the same font). */
function textWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    if (ch === ' ') w += 3.9;
    else if (ch === '·' || ch === '.' || ch === ',' || ch === 'i' || ch === 'l' || ch === 'j') w += 3.4;
    else if (ch === '★') w += 9.5;
    else if (/[0-9]/.test(ch)) w += 7;
    else if (/[A-Z]/.test(ch)) w += 7.6;
    else if (ch === 'm' || ch === 'w') w += 9.9;
    else if (ch === 'f' || ch === 'r' || ch === 't') w += 4.6;
    else w += 6.6;
  }
  return Math.ceil(w);
}

const escapeXml = (s: string): string =>
  s.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!,
  );

export interface BadgeInput {
  label: string;
  message: string;
  /** Background of the message part: a CSS color the white text contrasts with. */
  color: string;
}

export function badgeSvg({ label, message, color }: BadgeInput): string {
  const pad = 6;
  const lw = textWidth(label) + pad * 2;
  const mw = textWidth(message) + pad * 2;
  const w = lw + mw;
  const title = escapeXml(`${label}: ${message}`);
  const l = escapeXml(label);
  const m = escapeXml(message);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${title}">`,
    `<title>${title}</title>`,
    '<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>',
    `<clipPath id="r"><rect width="${w}" height="20" rx="3" fill="#fff"/></clipPath>`,
    `<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#24253a"/><rect x="${lw}" width="${mw}" height="20" fill="${escapeXml(color)}"/><rect width="${w}" height="20" fill="url(#s)"/></g>`,
    '<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">',
    `<text x="${lw / 2}" y="15" fill="#010101" fill-opacity=".3">${l}</text><text x="${lw / 2}" y="14">${l}</text>`,
    `<text x="${lw + mw / 2}" y="15" fill="#010101" fill-opacity=".3">${m}</text><text x="${lw + mw / 2}" y="14">${m}</text>`,
    '</g></svg>',
  ].join('');
}

/** Message of a package badge: the number of tools it installs into, and its rating when it has one. */
export function packageBadge(tools: number, rating: { average: number | null; count: number }): BadgeInput {
  const parts = [tools === 0 ? 'no tool yet' : tools === 1 ? '1 tool' : `${tools} tools`];
  if (rating.average !== null && rating.count > 0) parts.push(`★ ${rating.average.toFixed(1)}`);
  return { label: 'Agenteca', message: parts.join(' · '), color: tools === 0 ? '#6b6f85' : '#5646ff' };
}
