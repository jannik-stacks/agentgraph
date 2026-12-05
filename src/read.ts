import { constants, existsSync, readdirSync, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { Config, Formatter, Result, Schema } from 'effect';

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

export const maxPluginFileBytes = 1_048_576;

export const isPlainPath = (path: string) =>
  !isAbsolute(path) && path.split('/').every(p => !['', '.', '..'].includes(p) && !p.includes('\\'));

export const findPathUnder = async (root: string, path: string) => {
  if (!isPlainPath(path)) throw new Error(`${path}: not a plain relative path`);
  let at = root;
  for (const part of ['', ...path.split('/')]) {
    at = join(at, part);
    if ((await lstat(at).catch(readOrUndefined))?.isSymbolicLink())
      throw new Error(`${path}: ${relative(root, at) || '.'} is a symlink`);
  }
  return at;
};

export const readFileUnder = async (root: string, path: string) => {
  const file = await open(
    await findPathUnder(root, path),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch(readOrUndefined);
  if (!file) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`${path}: not a regular file`);
    const bytes = stat.size <= maxPluginFileBytes ? await file.readFile() : undefined;
    if (!bytes || bytes.byteLength > maxPluginFileBytes) throw new Error(`${path}: over ${maxPluginFileBytes} bytes`);
    return bytes.toString('utf8');
  } finally {
    await file.close();
  }
};

export const removeNonFilesUnder = async (root: string): Promise<number> => {
  let bytes = 0;
  for (const entry of (await readdir(root, { withFileTypes: true }).catch(readOrUndefined)) ?? []) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) bytes += await removeNonFilesUnder(path);
    else if (entry.isFile()) bytes += (await lstat(path)).size;
    else await rm(path, { force: true });
  }
  return bytes;
};

export const writeFileUnder = async (root: string, path: string, text: string) => {
  if (Buffer.byteLength(text) > maxPluginFileBytes) throw new Error(`${path}: over ${maxPluginFileBytes} bytes`);
  const file = await findPathUnder(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.${process.pid}.tmp`, text);
  await rename(`${file}.${process.pid}.tmp`, file);
};

export const formatCause = (cause: unknown): string => {
  try {
    if (cause instanceof Error) return cause.message;
    if (typeof cause === 'string') return cause;
    const util = globalThis.process?.getBuiltinModule?.('node:util');
    return util ? util.inspect(cause, { depth: 2 }) : Formatter.format(cause);
  } catch {
    return 'an unprintable value';
  }
};

export const readPluginEnv = (names: readonly string[]) =>
  Config.all(
    names.map(name =>
      Config.String(name).pipe(
        Config.orElse(() => Config.String(`${name}_FILE`).pipe(Config.map(file => readFileSync(file, 'utf8')))),
        Config.withDefault('')
      )
    )
  ).pipe(Config.map(values => Object.fromEntries(names.flatMap((name, i) => (values[i] ? [[name, values[i]]] : [])))));
