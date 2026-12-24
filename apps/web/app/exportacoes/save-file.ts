import type { ExportFormat } from './export-contract';

const FILE_NAME =
  /filename="(seshat-exportacao-\d{4}-\d{2}-\d{2}\.(?:json|zip))"/u;

/** The name the server gave, which holds only a date, or a plain one. */
export function responseFileName(
  headers: Headers,
  format: ExportFormat,
): string {
  return (
    FILE_NAME.exec(headers.get('content-disposition') ?? '')?.[1] ??
    `seshat-exportacao.${format === 'csv' ? 'zip' : 'json'}`
  );
}

/** Hands a file already in memory to the browser, without any server link. */
export function saveFile(file: Blob, name: string): void {
  const url = URL.createObjectURL(file);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Revoking at once can cancel the save in some browsers.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}
