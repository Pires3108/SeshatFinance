import type { ExportDocument } from './build-export.js';
import { EXPORT_INCLUSION_FIELD } from './export-contract.js';

/**
 * The canonical JSON of an export (ADR-060) in chunks that joined are one
 * UTF-8 document: the manifest and then `data`, with every set in contract
 * order and one record per line. Values are never escaped for spreadsheets.
 */
export async function* serializeExportJson(
  document: ExportDocument,
): AsyncGenerator<string> {
  yield `{\n"manifest": ${JSON.stringify(document.manifest)},\n"data": {`;
  let firstSet = true;
  for (const set of document.sets) {
    yield `${firstSet ? '' : ','}\n${JSON.stringify(set.name)}: [`;
    firstSet = false;
    let firstRow = true;
    for await (const page of set.pages()) {
      let chunk = '';
      for (const row of page) {
        chunk += `${firstRow ? '' : ','}\n${JSON.stringify({
          ...row.values,
          [EXPORT_INCLUSION_FIELD]: row.inclusion,
        })}`;
        firstRow = false;
      }
      yield chunk;
    }
    yield firstRow ? ']' : '\n]';
  }
  yield '\n}\n}\n';
}
