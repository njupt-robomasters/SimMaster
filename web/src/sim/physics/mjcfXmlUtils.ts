/**
 * Lightweight, dependency-free MJCF XML helpers shared across ZIP validation,
 * asset loading, and scene composition. Supports single/double quotes and
 * arbitrary attribute ordering without relying on `DOMParser`.
 */

export function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

export function getXmlAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2] ?? '') : null;
}

export function removeXmlAttr(attrs: string, name: string): string {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'gi');
  return attrs.replace(re, '');
}

export function replaceXmlAttr(attrs: string, name: string, value: string): string {
  const re = new RegExp(`((?:^|\\s))${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'i');
  if (re.test(attrs)) {
    return attrs.replace(re, `$1${name}="${value}"`);
  }
  return `${attrs} ${name}="${value}"`;
}

export function extractUniqueMeshFiles(xml: string): string[] {
  const cleaned = stripXmlComments(xml);
  const seen = new Set<string>();
  const out: string[] = [];
  const meshTagRegex = /<mesh\b([^>]*?)\/?\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = meshTagRegex.exec(cleaned)) !== null) {
    const file = getXmlAttr(match[1] ?? '', 'file');
    if (file && !seen.has(file)) {
      seen.add(file);
      out.push(file);
    }
  }
  return out;
}

export function applyBaseLinkSpawnXml(
  robotWorldInner: string,
  posStr: string,
  quatStr: string,
): string {
  let replaced = false;
  return robotWorldInner.replace(/<body\b([^>]*?)(\/?)>/gi, (full, attrs: string, slash: string) => {
    if (replaced || getXmlAttr(attrs, 'name') !== 'base_link') return full;
    replaced = true;
    const cleaned = removeXmlAttr(removeXmlAttr(removeXmlAttr(attrs, 'name'), 'pos'), 'quat');
    return `<body name="base_link" pos="${posStr}" quat="${quatStr}"${cleaned}${slash}>`;
  });
}
