/**
 * A minimal, safe OFX reader for 1.x (SGML, leaf tags usually unclosed) and
 * 2.x (XML). It never resolves DTDs, entities or external references: any
 * markup declaration (`<!DOCTYPE`, `<!ENTITY`, `<![CDATA[`, ...) is refused,
 * and only the five predefined XML entities and numeric character
 * references are decoded.
 */

export interface OfxElement {
  readonly name: string;
  /** Text of a leaf element (trimmed, entities decoded); null for groups. */
  value: string | null;
  readonly children: OfxElement[];
}

export type OfxReadResult =
  | Readonly<{ ok: true; root: OfxElement }>
  | Readonly<{ ok: false; reason: 'unreadable_content' | 'unsafe_content' }>;

const MAX_DEPTH = 64;
const tagName = /^[A-Za-z][A-Za-z0-9._]*$/u;
/** Any markup declaration other than a comment opener. */
const unsafeMarkup = /<!(?!--)|<!DOCTYPE|<!ENTITY/iu;

/** Decodes the file using the charset its header declares. */
export function decodeOfx(bytes: Uint8Array): string {
  const start =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const body = bytes.subarray(start);
  const preview = new TextDecoder('latin1').decode(body.subarray(0, 2048));
  const charset = declaredCharset(preview);
  if (charset === 'windows-1252') {
    return new TextDecoder('windows-1252').decode(body);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return new TextDecoder('windows-1252').decode(body);
  }
}

function declaredCharset(preview: string): 'utf-8' | 'windows-1252' | null {
  const xmlEncoding = /<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/iu.exec(
    preview,
  )?.[1];
  const sgmlEncoding = /^\s*ENCODING:\s*(\S+)/imu.exec(preview)?.[1];
  const sgmlCharset = /^\s*CHARSET:\s*(\S+)/imu.exec(preview)?.[1];
  const values = [xmlEncoding, sgmlEncoding, sgmlCharset]
    .filter((value): value is string => value !== undefined)
    .map((value) => value.toLowerCase());
  if (values.some((value) => value === 'utf-8' || value === 'utf8')) {
    return 'utf-8';
  }
  if (
    values.some((value) =>
      ['1252', 'windows-1252', 'cp1252', 'iso-8859-1', 'latin1'].includes(
        value,
      ),
    )
  ) {
    return 'windows-1252';
  }
  return null;
}

/** Reads the `<OFX>` element; header lines and `<?...?>` are skipped. */
export function readOfxDocument(text: string): OfxReadResult {
  if (unsafeMarkup.test(text)) {
    return { ok: false, reason: 'unsafe_content' };
  }
  const withoutComments = text.replace(/<!--[\s\S]*?-->/gu, '');
  const start = withoutComments.search(/<OFX>/iu);
  if (start < 0) return { ok: false, reason: 'unreadable_content' };
  const body = withoutComments.slice(start);

  const root: OfxElement = { children: [], name: '#document', value: null };
  const stack: OfxElement[] = [root];
  /** The last opened element still waiting for text or children. */
  let pendingLeaf: OfxElement | null = null;
  let position = 0;
  while (position < body.length) {
    const open = body.indexOf('<', position);
    const text = body.slice(position, open < 0 ? body.length : open);
    if (text.trim().length > 0) {
      const current = stack.at(-1);
      if (pendingLeaf === null || current !== pendingLeaf) {
        return { ok: false, reason: 'unreadable_content' };
      }
      pendingLeaf.value = decodeEntities(text.trim());
      // An SGML leaf has no end tag: it ends with its text.
      stack.pop();
      pendingLeaf = null;
    }
    if (open < 0) break;
    const close = body.indexOf('>', open);
    if (close < 0) return { ok: false, reason: 'unreadable_content' };
    const raw = body.slice(open + 1, close).trim();
    position = close + 1;
    if (raw.startsWith('?')) continue;
    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim().toUpperCase();
      if (!tagName.test(name)) {
        return { ok: false, reason: 'unreadable_content' };
      }
      pendingLeaf = null;
      const index = lastIndexOf(stack, name);
      // A stray end tag of an already-closed SGML leaf is ignored.
      if (index > 0) stack.length = index;
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const name = (selfClosing ? raw.slice(0, -1) : raw).trim().toUpperCase();
    if (!tagName.test(name)) return { ok: false, reason: 'unreadable_content' };
    const element: OfxElement = { children: [], name, value: null };
    const parent = stack.at(-1);
    if (parent === undefined)
      return { ok: false, reason: 'unreadable_content' };
    parent.children.push(element);
    if (selfClosing) {
      pendingLeaf = null;
      continue;
    }
    if (stack.length > MAX_DEPTH) {
      return { ok: false, reason: 'unreadable_content' };
    }
    stack.push(element);
    pendingLeaf = element;
  }
  const ofx = root.children.find((element) => element.name === 'OFX');
  return ofx === undefined
    ? { ok: false, reason: 'unreadable_content' }
    : { ok: true, root: ofx };
}

function lastIndexOf(stack: readonly OfxElement[], name: string): number {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    if (stack[index]?.name === name) return index;
  }
  return -1;
}

const namedEntities: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};

/** Decodes predefined and numeric references; anything else stays literal. */
function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/giu,
    (match, entity: string) => {
      if (entity.startsWith('#')) {
        const code =
          entity[1] === 'x' || entity[1] === 'X'
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
        return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : match;
      }
      return namedEntities[entity.toLowerCase()] ?? match;
    },
  );
}

export function childValue(element: OfxElement, name: string): string | null {
  return element.children.find((child) => child.name === name)?.value ?? null;
}

export function child(element: OfxElement, name: string): OfxElement | null {
  return element.children.find((item) => item.name === name) ?? null;
}
