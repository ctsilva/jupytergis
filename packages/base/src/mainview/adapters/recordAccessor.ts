export const DEFAULT_POLYGON_FIELD = 'polygon';

export type RecordGetter = (record: unknown) => unknown;

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const MEMBER_PATH = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;

/**
 * Reads a property path from a record.
 *
 * `name` and `name.a.b` walk the record. `param => param.a.b` walks from
 * the parameter, which stands for the record. Parentheses around the
 * parameter are optional. Anything else is rejected.
 */
export function compileGetter(expression: string): RecordGetter {
  const keys = propertyKeys(expression.trim());
  if (!keys) {
    throw new Error(`Unsupported getter "${expression.trim()}"`);
  }

  return readProperties(keys);
}

function propertyKeys(expression: string): string[] | null {
  const arrowAt = expression.indexOf('=>');
  if (arrowAt === -1) {
    return MEMBER_PATH.test(expression) ? expression.split('.') : null;
  }

  let parameter = expression.slice(0, arrowAt).trim();
  if (parameter.startsWith('(') && parameter.endsWith(')')) {
    parameter = parameter.slice(1, -1).trim();
  }

  if (!IDENTIFIER.test(parameter)) {
    return null;
  }

  const body = expression.slice(arrowAt + 2).trim();
  if (!body.startsWith(`${parameter}.`) || !MEMBER_PATH.test(body)) {
    return null;
  }

  return body.split('.').slice(1);
}

function readProperties(keys: string[]): RecordGetter {
  return (record) => {
    let value = record;
    for (const key of keys) {
      if (value === null || typeof value !== 'object') {
        return undefined;
      }

      value = (value as Record<string, unknown>)[key];
    }

    return value;
  };
}
