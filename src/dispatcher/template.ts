import type { Provider } from '../lib/types.js';

function getValue(source: Record<string, unknown>, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((current, segment) => {
      if (current === null || typeof current !== 'object') {
        return undefined;
      }
      return (current as Record<string, unknown>)[segment];
    }, source);
}

export function renderPayloadTemplate(template: string, payload: Record<string, unknown>): string {
  return template.replace(/{{\s*([^}]+?)\s*}}/g, (_match, rawPath: string) => {
    const value = getValue(payload, rawPath.trim());
    if (value === undefined || value === null) {
      return '';
    }
    return typeof value === 'string' ? value : JSON.stringify(value);
  });
}

export function resolveHeaderEnvTemplates(headers: Record<string, string>): Record<string, string> {
  const resolvedEntries = Object.entries(headers).map(([key, value]) => {
    const resolvedValue = value.replace(/\$\{env\.([A-Z0-9_]+)\}/gi, (_match, envKey: string) => {
      return process.env[envKey] ?? '';
    });
    return [key, resolvedValue];
  });

  return Object.fromEntries(resolvedEntries);
}

export function renderUrl(provider: Provider, payload: Record<string, unknown>): string {
  return renderPayloadTemplate(provider.urlTemplate, payload);
}

export function renderHeaders(
  provider: Provider,
  payload: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(provider.resolvedHeaders).map(([key, value]) => [
      key,
      renderPayloadTemplate(value, payload),
    ]),
  );
}

export function renderBody(provider: Provider, payload: Record<string, unknown>): string {
  if (provider.bodyTemplate === null) {
    return JSON.stringify(payload);
  }

  return renderPayloadTemplate(provider.bodyTemplate, payload);
}
