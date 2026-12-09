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

type Failure = Readonly<{
  ok: false;
  reason: 'unreadable_content' | 'unsafe_content';
}>;

/** Removes `<!-- ... -->` in linear time; an unclosed comment is unreadable. */
function stripComments(text: string): string | Failure {
  const parts: string[] = [];
  let position = 0;
  for (;;) {
    const open = text.indexOf('<!--', position);
    if (open < 0) break;
    const close = text.indexOf('-->', open + 4);
    if (close < 0) return { ok: false, reason: 'unreadable_content' };
    parts.push(text.slice(position, open));
    position = close + 3;
  }
  parts.push(text.slice(position));
  return parts.join('');
}

/** A tag at the current position: `<NAME>`, `</NAME>` or `<NAME/>`. */
const tagAt = /<(\/?)\s*([A-Za-z][A-Za-z0-9._]*)\s*(\/?)>/uy;
const endTags = /<\/\s*([A-Za-z][A-Za-z0-9._]*)\s*>/gu;

/**
 * Reads the `<OFX>` element; header lines and `<?...?>` are skipped. An
 * element whose name never has an end tag in the file is an SGML leaf: it
 * ends with its text, or empty when another tag follows directly. A `<`
 * that does not start a tag is text.
 */
export function readOfxDocument(text: string): OfxReadResult {
  if (unsafeMarkup.test(text)) {
    return { ok: false, reason: 'unsafe_content' };
  }
  const withoutComments = stripComments(text);
  if (typeof withoutComments !== 'string') return withoutComments;
  const start = withoutComments.search(/<OFX>/iu);
  if (start < 0) return { ok: false, reason: 'unreadable_content' };
  const body = withoutComments.slice(start);
  const closedNames = new Set(
    Array.from(body.matchAll(endTags), (match) =>
      (match[1] ?? '').toUpperCase(),
    ),
  );

  const root: OfxElement = { children: [], name: '#document', value: null };
  const stack: OfxElement[] = [root];
  /** The last opened element still waiting for text or children. */
  let pendingLeaf: OfxElement | null = null;
  let textStart = 0;
  let cursor = 0;
  for (;;) {
    let open = body.indexOf('<', cursor);
    let tag: RegExpExecArray | null = null;
    let processingInstructionEnd = -1;
    while (open >= 0) {
      if (body.startsWith('<?', open)) {
        processingInstructionEnd = body.indexOf('>', open);
        if (processingInstructionEnd < 0) {
          return { ok: false, reason: 'unreadable_content' };
        }
        break;
      }
      tagAt.lastIndex = open;
      tag = tagAt.exec(body);
      if (tag !== null) break;
      open = body.indexOf('<', open + 1);
    }
    const content = body.slice(textStart, open < 0 ? body.length : open);
    if (content.trim().length > 0) {
      if (pendingLeaf === null || stack.at(-1) !== pendingLeaf) {
        return { ok: false, reason: 'unreadable_content' };
      }
      pendingLeaf.value = decodeEntities(content.trim());
      // An SGML leaf has no end tag: it ends with its text.
      stack.pop();
      pendingLeaf = null;
    }
    if (open < 0) break;
    if (processingInstructionEnd >= 0) {
      textStart = cursor = processingInstructionEnd + 1;
      continue;
    }
    if (tag === null) break;
    textStart = cursor = open + tag[0].length;
    const name = (tag[2] ?? '').toUpperCase();
    if (tag[1] === '/') {
      pendingLeaf = null;
      const index = lastIndexOf(stack, name);
      // A stray end tag of an already-closed SGML leaf is ignored.
      if (index > 0) stack.length = index;
      continue;
    }
    if (
      pendingLeaf !== null &&
      stack.at(-1) === pendingLeaf &&
      !closedNames.has(pendingLeaf.name)
    ) {
      // An empty SGML leaf: it never has children.
      stack.pop();
    }
    pendingLeaf = null;
    const element: OfxElement = { children: [], name, value: null };
    const parent = stack.at(-1);
    if (parent === undefined) {
      return { ok: false, reason: 'unreadable_content' };
    }
    parent.children.push(element);
    if (tag[3] === '/') continue;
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
