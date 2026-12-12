import { isDeepStrictEqual } from 'node:util';
import { Document as MongooseDocument, mongo } from 'mongoose';

export type Document = Record<string, unknown>;

export function isDocument(value: unknown): value is Document {
  return (
    value !== null &&
    typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

// Store BSON values such as Date, ObjectId and binary in Extended JSON.
// Regular numbers remain JSON numbers so PostgreSQL can compare and index them.
function encode(value: unknown): unknown {
  if (Array.isArray(value)) return Array.from(value, encode);
  if (value instanceof MongooseDocument) {
    return encode(
      value.toObject({ depopulate: true, flattenMaps: true, transform: false }),
    );
  }
  if (value instanceof Map) return encode(Object.fromEntries(value));
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Buffer.isBuffer(value))
    return mongo.BSON.EJSON.serialize(new mongo.BSON.Binary(value));
  if (isDocument(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, encode(item)]),
    );
  }
  if (typeof value === 'object' && value !== null) {
    return mongo.BSON.EJSON.serialize(value, { relaxed: false });
  }
  return value;
}

export function json(value: unknown) {
  return JSON.stringify(encode(value));
}

export function decode<T>(value: unknown): T {
  // relaxed mode preserves JS numbers while restoring BSON dates and IDs.
  return mongo.BSON.EJSON.deserialize(value as Document) as T;
}

export function rowId(id: unknown): string {
  if (typeof id === 'string') return id;
  if (id instanceof mongo.ObjectId) return id.toHexString();
  throw new Error('Unsupported document ID in a live collection.');
}

function get(value: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (parent, key) =>
        parent && typeof parent === 'object' && Object.hasOwn(parent, key)
          ? (parent as Document)[key]
          : undefined,
      value,
    );
}

function set(document: Document, path: string, value: unknown) {
  const keys = path.split('.');
  let parent = document;
  for (const key of keys.slice(0, -1)) {
    if (
      !Object.hasOwn(parent, key) ||
      typeof parent[key] !== 'object' ||
      !parent[key]
    ) {
      Object.defineProperty(parent, key, {
        value: {},
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    parent = parent[key] as Document;
  }
  const field = keys.at(-1)!;
  Object.defineProperty(parent, field, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function unset(document: Document, path: string) {
  const separator = path.lastIndexOf('.');
  const parent =
    separator === -1 ? document : get(document, path.slice(0, separator));
  if (isDocument(parent)) delete parent[path.slice(separator + 1)];
}

export function project(document: Document, fields?: Document) {
  if (!fields || !Object.keys(fields).length) return document;
  const include = Object.keys(fields).filter((key) => Boolean(fields[key]));
  if (
    include.some((key) => key !== '_id') ||
    (include.length === 1 && Object.keys(fields).length === 1)
  ) {
    const result = fields._id === 0 ? {} : { _id: document._id };
    for (const key of include) {
      const value = get(document, key);
      if (value !== undefined) set(result, key, value);
    }
    return result;
  }
  for (const key of Object.keys(fields)) if (!fields[key]) unset(document, key);
  return document;
}

function matches(value: unknown, condition: unknown): boolean {
  if (!isDocument(condition)) return isDeepStrictEqual(value, condition);
  if (Array.isArray(condition.$in))
    return condition.$in.some((item) => matches(value, item));
  if (Array.isArray(condition.$or))
    return condition.$or.some((item) => matches(value, item));
  if ('$exists' in condition)
    return (value !== undefined) === condition.$exists;
  return Object.entries(condition).every(([path, item]) =>
    matches(get(value, path), item),
  );
}

function compare(first: unknown, second: unknown): number {
  if (first === second) return 0;
  if (first == null) return -1;
  if (second == null) return 1;
  const left =
    first instanceof Date ? first.getTime() : (first as number | string);
  const right =
    second instanceof Date ? second.getTime() : (second as number | string);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function applyUpdate(
  document: Document,
  filter: Document,
  update: Document,
  inserting = false,
) {
  for (const [operator, payload] of Object.entries(update)) {
    if (!isDocument(payload)) throw new Error(`Invalid update: ${operator}`);
    for (const [field, value] of Object.entries(payload)) {
      if (value === undefined) continue;
      let path = field;
      if (field.includes('.$.')) {
        const [array, suffix] = field.split('.$.');
        const condition = filter[array] as { $elemMatch: Document };
        const index = (get(document, array) as unknown[]).findIndex((item) =>
          matches(item, condition.$elemMatch),
        );
        if (index === -1) continue;
        path = `${array}.${index}.${suffix}`;
      }
      const current = get(document, path);
      switch (operator) {
        case '$set':
          set(document, path, value);
          break;
        case '$setOnInsert':
          if (inserting) set(document, path, value);
          break;
        case '$unset':
          unset(document, path);
          break;
        case '$inc':
          set(document, path, Number(current ?? 0) + Number(value));
          break;
        case '$max':
          if (compare(value, current) > 0) set(document, path, value);
          break;
        case '$currentDate':
          set(document, path, new Date());
          break;
        case '$pull':
          if (Array.isArray(current))
            set(
              document,
              path,
              current.filter((item) => !matches(item, value)),
            );
          break;
        case '$addToSet':
        case '$push': {
          const array = Array.isArray(current) ? [...current] : [];
          const values =
            isDocument(value) && Array.isArray(value.$each)
              ? value.$each
              : [value];
          for (const item of values) {
            if (
              operator === '$push' ||
              !array.some((entry) => isDeepStrictEqual(entry, item))
            )
              array.push(item);
          }
          if (isDocument(value) && isDocument(value.$sort)) {
            const order = Object.entries(value.$sort);
            array.sort((a, b) =>
              order.reduce(
                (result, [key, direction]) =>
                  result ||
                  compare(get(a, key), get(b, key)) * Number(direction),
                0,
              ),
            );
          }
          const slice = isDocument(value) ? value.$slice : undefined;
          set(
            document,
            path,
            typeof slice === 'number'
              ? slice < 0
                ? array.slice(slice)
                : array.slice(0, slice)
              : array,
          );
          break;
        }
        default:
          throw new Error(`Unsupported update: ${operator}`);
      }
    }
  }
  return document;
}
