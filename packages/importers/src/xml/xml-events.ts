import { decodeEntities } from './xml-entities.js';

/**
 * A small, linear-time XML scanner for spreadsheet parts. It never resolves
 * DTDs or entities: any `<!DOCTYPE`, `<!ENTITY` or other declaration is
 * unsafe, and only predefined and numeric references are decoded. Names and
 * attribute keys are local names (the namespace prefix is dropped).
 */
export type XmlEvent =
  | Readonly<{
      type: 'open';
      name: string;
      attributes: Readonly<Record<string, string>>;
      selfClosing: boolean;
    }>
  | Readonly<{ type: 'close'; name: string }>
  | Readonly<{ type: 'text'; text: string }>;

export class XmlReadError extends Error {
  public constructor(
    public readonly reason: 'unreadable_content' | 'unsafe_content',
  ) {
    super('The XML part could not be read safely.');
    this.name = 'XmlReadError';
  }
}

/** Callbacks return `true` to stop scanning early. */
export type XmlHandler = Readonly<{
  open?: (
    name: string,
    attributes: Readonly<Record<string, string>>,
    selfClosing: boolean,
  ) => boolean | undefined;
  close?: (name: string) => boolean | undefined;
  text?: (text: string) => boolean | undefined;
}>;

const GT = 62;
const SLASH = 47;
const EQUALS = 61;
const QUOTE = 34;
const APOSTROPHE = 39;
const noAttributes: Readonly<Record<string, string>> = Object.freeze({});

function isNameStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
  );
}

function isNameChar(code: number): boolean {
  return (
    isNameStart(code) ||
    (code >= 48 && code <= 57) ||
    code === 58 ||
    code === 45 ||
    code === 46
  );
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function localName(name: string): string {
  const colon = name.lastIndexOf(':');
  return colon < 0 ? name : name.slice(colon + 1);
}

function decoded(raw: string): string {
  return raw.includes('&') ? decodeEntities(raw) : raw;
}

function unreadable(): never {
  throw new XmlReadError('unreadable_content');
}

function skipPast(text: string, marker: string, from: number): number {
  const end = text.indexOf(marker, from);
  if (end < 0) unreadable();
  return end + marker.length;
}

/** Scans `text` once, calling the handler for each open, close and text. */
export function scanXml(text: string, handler: XmlHandler): void {
  const length = text.length;
  let position = 0;
  while (position < length) {
    const open = text.indexOf('<', position);
    const end = open < 0 ? length : open;
    if (end > position && handler.text?.(decoded(text.slice(position, end)))) {
      return;
    }
    if (open < 0) return;
    const next = text.charCodeAt(open + 1);
    if (next === 63 /* ? */) {
      position = skipPast(text, '?>', open + 2);
      continue;
    }
    if (next === 33 /* ! */) {
      if (text.startsWith('<!--', open)) {
        position = skipPast(text, '-->', open + 4);
        continue;
      }
      if (text.startsWith('<![CDATA[', open)) {
        const close = skipPast(text, ']]>', open + 9);
        if (handler.text?.(text.slice(open + 9, close - 3))) return;
        position = close;
        continue;
      }
      throw new XmlReadError('unsafe_content');
    }
    let cursor = open + 1;
    const closing = next === SLASH;
    if (closing) cursor += 1;
    const nameStart = cursor;
    if (!isNameStart(text.charCodeAt(cursor))) unreadable();
    while (cursor < length && isNameChar(text.charCodeAt(cursor))) cursor += 1;
    const name = localName(text.slice(nameStart, cursor));
    if (closing) {
      while (isSpace(text.charCodeAt(cursor))) cursor += 1;
      if (text.charCodeAt(cursor) !== GT) unreadable();
      position = cursor + 1;
      if (handler.close?.(name)) return;
      continue;
    }
    let attributes: Record<string, string> | null = null;
    let selfClosing = false;
    for (;;) {
      const before = cursor;
      while (isSpace(text.charCodeAt(cursor))) cursor += 1;
      const code = text.charCodeAt(cursor);
      if (code === GT) {
        cursor += 1;
        break;
      }
      if (code === SLASH && text.charCodeAt(cursor + 1) === GT) {
        selfClosing = true;
        cursor += 2;
        break;
      }
      if (cursor === before || !isNameStart(code)) unreadable();
      const keyStart = cursor;
      while (cursor < length && isNameChar(text.charCodeAt(cursor))) {
        cursor += 1;
      }
      const key = text.slice(keyStart, cursor);
      while (isSpace(text.charCodeAt(cursor))) cursor += 1;
      if (text.charCodeAt(cursor) !== EQUALS) unreadable();
      cursor += 1;
      while (isSpace(text.charCodeAt(cursor))) cursor += 1;
      const quote = text.charCodeAt(cursor);
      if (quote !== QUOTE && quote !== APOSTROPHE) unreadable();
      const valueEnd = text.indexOf(quote === QUOTE ? '"' : "'", cursor + 1);
      if (valueEnd < 0) unreadable();
      const value = text.slice(cursor + 1, valueEnd);
      if (value.includes('<')) unreadable();
      cursor = valueEnd + 1;
      if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
      const local = localName(key);
      // Never let a file name a prototype key.
      if (local === '__proto__' || local === 'constructor') continue;
      attributes ??= {};
      attributes[local] = decoded(value);
    }
    position = cursor;
    if (handler.open?.(name, attributes ?? noAttributes, selfClosing)) return;
    if (selfClosing && handler.close?.(name)) return;
  }
}

/** All events of a small part (content types, workbook, relationships). */
export function xmlEvents(text: string): XmlEvent[] {
  const events: XmlEvent[] = [];
  scanXml(text, {
    close: (name) => {
      events.push({ name, type: 'close' });
      return undefined;
    },
    open: (name, attributes, selfClosing) => {
      events.push({ attributes, name, selfClosing, type: 'open' });
      return undefined;
    },
    text: (value) => {
      events.push({ text: value, type: 'text' });
      return undefined;
    },
  });
  return events;
}
