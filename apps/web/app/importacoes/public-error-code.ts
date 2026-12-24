/** The allow-listed `code` of a BFF error body, when there is one. */
export async function publicErrorCode(
  response: Response,
): Promise<string | undefined> {
  try {
    const data: unknown = await response.json();
    const code =
      typeof data === 'object' && data !== null
        ? (data as Record<string, unknown>).code
        : undefined;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}
