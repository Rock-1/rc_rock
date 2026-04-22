import { createHash } from 'node:crypto';

import pino from 'pino';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const JSON_PATH_TOKEN = /(?:^|\.)([^.[\]]+)|\[(\*|\d+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\]/g;

function stableHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex').slice(0, 8);
}

function parseJsonPath(path: string): string[] {
  const normalized = path.trim().replace(/^\$/, '');
  const tokens: string[] = [];
  JSON_PATH_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null = JSON_PATH_TOKEN.exec(normalized);

  while (match) {
    const token = match[1] ?? match[2];
    if (token !== undefined) {
      tokens.push(token.replace(/^['"]|['"]$/g, ''));
    }
    match = JSON_PATH_TOKEN.exec(normalized);
  }

  return tokens;
}

function redactAtPath(target: JsonValue, tokens: string[], depth = 0): void {
  if (target === null || depth >= tokens.length) {
    return;
  }

  const token = tokens[depth];
  if (Array.isArray(target)) {
    if (token === '*') {
      for (const item of target) {
        redactAtPath(item, tokens, depth + 1);
      }
      return;
    }

    const index = Number.parseInt(token, 10);
    if (!Number.isNaN(index) && index in target) {
      if (depth === tokens.length - 1) {
        target[index] = `[REDACTED:${stableHash(target[index])}]`;
        return;
      }
      redactAtPath(target[index], tokens, depth + 1);
    }
    return;
  }

  if (typeof target !== 'object') {
    return;
  }

  if (token === '*') {
    for (const value of Object.values(target)) {
      redactAtPath(value, tokens, depth + 1);
    }
    return;
  }

  if (!(token in target)) {
    return;
  }

  if (depth === tokens.length - 1) {
    target[token] = `[REDACTED:${stableHash(target[token])}]`;
    return;
  }

  redactAtPath(target[token], tokens, depth + 1);
}

export function redactByPaths<T>(value: T, paths: string[]): T {
  if (value === null || typeof value !== 'object' || paths.length === 0) {
    return value;
  }

  const clone = JSON.parse(JSON.stringify(value)) as JsonValue;
  for (const path of paths) {
    redactAtPath(clone, parseJsonPath(path));
  }
  return clone as T;
}

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  transport:
    process.env.NODE_ENV === 'development'
      ? {
          target: 'pino-pretty',
          options: {
            colorize: true,
            singleLine: true,
            translateTime: 'SYS:standard',
          },
        }
      : undefined,
});
