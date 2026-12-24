import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { Sha256ContentDigest } from '../digest/sha256-content-digest.js';
import {
  xlsxEntries,
  xlsxFixture,
  zipFixture,
} from '../testing/xlsx-builder.fixture.js';
import { SignatureImportFileInspector } from './signature-file-inspector.js';

const inspector = new SignatureImportFileInspector();
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('SignatureImportFileInspector (RNF-030)', () => {
  it('accepts text statements by extension and content', () => {
    expect(
      inspector.inspect({
        bytes: text('data,descricao,valor\n'),
        fileName: 'a.CSV',
      }),
    ).toEqual({ format: 'csv', ok: true });
    expect(
      inspector.inspect({ bytes: text('﻿ {"v":1}'), fileName: 'a.json' }),
    ).toEqual({ format: 'json', ok: true });
    expect(
      inspector.inspect({ bytes: text('OFXHEADER:100\n'), fileName: 'a.ofx' }),
    ).toEqual({ format: 'ofx', ok: true });
    expect(
      inspector.inspect({
        bytes: xlsxFixture({ sheets: [{ name: 'Extrato', rows: '' }] }),
        fileName: 'a.xlsx',
      }),
    ).toEqual({ format: 'xlsx', ok: true });
  });

  it('accepts a PDF only by its signature (US-077)', () => {
    expect(
      inspector.inspect({ bytes: text('%PDF-1.7\n'), fileName: 'a.pdf' }),
    ).toEqual({ format: 'pdf', ok: true });
    for (const bytes of [png, text('data;valor\n'), text(' %PDF-1.7\n')]) {
      expect(inspector.inspect({ bytes, fileName: 'a.pdf' })).toEqual({
        ok: false,
        reason: 'signature_mismatch',
      });
    }
  });

  it('rejects a PNG renamed to .csv', () => {
    expect(inspector.inspect({ bytes: png, fileName: 'a.csv' })).toEqual({
      ok: false,
      reason: 'signature_mismatch',
    });
  });

  it('rejects binary content without a known signature', () => {
    expect(
      inspector.inspect({
        bytes: Uint8Array.from([0x64, 0x61, 0x00, 0x01]),
        fileName: 'a.csv',
      }),
    ).toEqual({ ok: false, reason: 'binary_content' });
  });

  it('rejects unsupported extensions, mismatched hints and empty files', () => {
    expect(inspector.inspect({ bytes: text('x'), fileName: 'a.exe' })).toEqual({
      ok: false,
      reason: 'unsupported_extension',
    });
    expect(inspector.inspect({ bytes: text('x'), fileName: 'csv' })).toEqual({
      ok: false,
      reason: 'unsupported_extension',
    });
    expect(
      inspector.inspect({
        bytes: text('x'),
        declaredFormat: 'ofx',
        fileName: 'a.csv',
      }),
    ).toEqual({ ok: false, reason: 'format_mismatch' });
    expect(
      inspector.inspect({ bytes: new Uint8Array(), fileName: 'a.csv' }),
    ).toEqual({ ok: false, reason: 'empty_file' });
  });

  it.each(['bank-ofx1-cp1252.ofx', 'card-ofx2.ofx'])(
    'accepts the OFX 1.x and 2.x fixture %s',
    (name) => {
      const bytes = readFileSync(
        new URL(`../../test/fixtures/${name}`, import.meta.url),
      );
      expect(inspector.inspect({ bytes, fileName: name })).toEqual({
        format: 'ofx',
        ok: true,
      });
    },
  );

  it('checks the content of JSON, OFX and XLSX', () => {
    expect(
      inspector.inspect({ bytes: text('data,x'), fileName: 'a.json' }),
    ).toEqual({ ok: false, reason: 'signature_mismatch' });
    expect(
      inspector.inspect({ bytes: text('<html>'), fileName: 'a.ofx' }),
    ).toEqual({ ok: false, reason: 'signature_mismatch' });
    expect(
      inspector.inspect({ bytes: text('data,x'), fileName: 'a.xlsx' }),
    ).toEqual({ ok: false, reason: 'signature_mismatch' });
  });
});

describe('Sha256ContentDigest', () => {
  it('hashes bytes as lowercase hex', () => {
    expect(new Sha256ContentDigest().sha256Hex(text('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('checks an XLSX package without inflating its sheets', () => {
    // A corrupt sheet (wrong CRC-32) is left to the parser, which reads the
    // workbook once; the inspection only reads the directory and types.
    const bytes = zipFixture(
      xlsxEntries({ sheets: [{ name: 'Extrato', rows: '' }] }).map((entry) =>
        entry.name === 'xl/worksheets/sheet1.xml'
          ? { ...entry, crc: 1 }
          : entry,
      ),
    );
    expect(inspector.inspect({ bytes, fileName: 'a.xlsx' })).toEqual({
      format: 'xlsx',
      ok: true,
    });
  });

  it('refuses unsafe, macro-enabled and non-spreadsheet XLSX packages', () => {
    const sheets = [{ name: 'Extrato', rows: '' }];
    const inspect = (bytes: Uint8Array): unknown =>
      inspector.inspect({ bytes, fileName: 'a.xlsx' });
    expect(
      inspect(
        xlsxFixture({
          extraEntries: [{ data: 'synthetic', name: 'xl/vbaProject.bin' }],
          sheets,
        }),
      ),
    ).toEqual({ ok: false, reason: 'macro_enabled' });
    expect(
      inspect(
        xlsxFixture({
          mainContentType:
            'application/vnd.ms-excel.sheet.macroEnabled.main+xml',
          sheets,
        }),
      ),
    ).toEqual({ ok: false, reason: 'macro_enabled' });
    expect(
      inspect(
        zipFixture([
          ...xlsxEntries({ sheets }),
          { data: 'x', name: '../escape.xml' },
        ]),
      ),
    ).toEqual({ ok: false, reason: 'unsafe_archive' });
    expect(
      inspect(zipFixture([{ data: '<a/>', name: 'word/document.xml' }])),
    ).toEqual({ ok: false, reason: 'signature_mismatch' });
    expect(
      inspect(
        Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      ),
    ).toEqual({ ok: false, reason: 'signature_mismatch' });
  });
});
