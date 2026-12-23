// Strip one leading UTF-8 BOM and reject malformed bytes instead of
// silently substituting a replacement character in SQL or a schema key.
export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
