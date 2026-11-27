import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { Result, Schema } from 'effect';

export const readDirOrEmpty = (dir: string) => readDirEntriesOrEmpty(dir).map(e => e.name);

export const readDirEntriesOrEmpty = (dir: string) =>
  readSyncOrUndefined(() => readdirSync(dir, { withFileTypes: true })) ?? [];

export const readSyncOrUndefined = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch (e) {
    return readOrUndefined(e);
  }
};

export const readOrUndefined = (error: unknown): undefined => {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
};

export const parseJson = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  text: string,
  at: string
): S['Type'] => {
  const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(schema))(text);
  if (Result.isFailure(decoded)) throw new Error(`${at}: ${decoded.failure.message}`);
  return decoded.success;
};

export const whyNotJson = (text: string) => {
  try {
    JSON.parse(text);
    return undefined;
  } catch (e) {
    return String(e);
  }
};

export const readRecordSync = (path: string) => {
  if (existsSync(path)) return readFileSync(path, 'utf8');
  return existsSync(`${path}.zst`) ? zstdDecompressSync(readFileSync(`${path}.zst`)).toString('utf8') : '';
};

export const parseJsonlRows = <S extends Schema.ConstraintDecoder<unknown>>(
  path: string,
  text: string,
  schema: S
): S['Type'][] =>
  text.split('\n').flatMap((line, i, lines) => {
    if (!line) return [];
    const why = i === lines.length - 1 ? whyNotJson(line) : undefined;
    if (why) {
      console.error(`${path}: 1 skipped incomplete JSONL row at line ${i + 1}: ${why}`);
      return [];
    }
    return [parseJson(schema, line, `${path}:${i + 1}`)];
  });

export const readJsonlRows = <S extends Schema.ConstraintDecoder<unknown>>(path: string, schema: S) =>
  parseJsonlRows(path, readRecordSync(path), schema);
