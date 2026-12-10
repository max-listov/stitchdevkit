import type { ReaderJsonDocument } from './node-contract-shape.ts';

function matchesPrimitiveType(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    default:
      return false;
  }
}

/** Validates a JSON value against a frozen reader JSON Schema, returning human-readable errors. */
export function validateAgainstReaderJsonDocument(
  schema: ReaderJsonDocument,
  value: unknown,
  location = '$',
): string[] {
  const errors: string[] = [];
  if (schema.anyOf !== undefined) {
    const matched = schema.anyOf.some(
      (branch) => validateAgainstReaderJsonDocument(branch, value, location).length === 0,
    );
    if (!matched) errors.push(`${location}: did not match any allowed branch`);
    return errors;
  }
  if (schema.const !== undefined) {
    if (value !== schema.const) {
      errors.push(`${location}: expected constant ${JSON.stringify(schema.const)}`);
    }
    return errors;
  }
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((candidate) => matchesPrimitiveType(candidate, value))) {
      errors.push(`${location}: expected type ${allowed.join('|')}`);
      return errors;
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${location}: string shorter than ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${location}: string longer than ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${location}: string failed pattern ${schema.pattern}`);
    }
    if (schema.enum !== undefined && !schema.enum.includes(value)) {
      errors.push(
        `${location}: value ${JSON.stringify(value)} is not in closed enum [${schema.enum.join(', ')}]`,
      );
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${location}: number below minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${location}: number above maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    for (let index = 0; index < value.length; index += 1) {
      errors.push(
        ...validateAgainstReaderJsonDocument(
          schema.items,
          value[index],
          `${location}[${index}]`,
        ),
      );
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const entries = new Map<string, unknown>(Object.entries(value));
    for (const requiredKey of schema.required ?? []) {
      if (!entries.has(requiredKey) || entries.get(requiredKey) === undefined) {
        errors.push(`${location}.${requiredKey}: missing required property`);
      }
    }
    if (schema.properties !== undefined) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (entries.has(key) && entries.get(key) !== undefined) {
          errors.push(
            ...validateAgainstReaderJsonDocument(
              propSchema,
              entries.get(key),
              `${location}.${key}`,
            ),
          );
        }
      }
    }
    if (
      typeof schema.additionalProperties === 'object' &&
      schema.additionalProperties !== null
    ) {
      const knownKeys = new Set(Object.keys(schema.properties ?? {}));
      for (const [key, entry] of entries) {
        if (!knownKeys.has(key)) {
          errors.push(
            ...validateAgainstReaderJsonDocument(
              schema.additionalProperties,
              entry,
              `${location}.${key}`,
            ),
          );
        }
      }
    }
  }
  return errors;
}

/**
 * Verifies that `next` is a backward-compatible evolution of frozen reader schema `previous`:
 * - adding optional/new properties or new `x-devkit-open-enum` values is allowed;
 * - removing properties, changing types/constants, dropping required fields, or changing a
 *   closed `enum` set fails with an explicit violation list.
 */
export function checkReaderSchemaEvolution(
  previous: ReaderJsonDocument,
  next: ReaderJsonDocument,
  location = '$',
): string[] {
  const violations: string[] = [];
  if (previous.const !== undefined && previous.const !== next.const) {
    violations.push(
      `${location}: constant changed from ${JSON.stringify(previous.const)} to ${JSON.stringify(next.const)}`,
    );
  }
  if (previous.type !== undefined) {
    const prevType = JSON.stringify(previous.type);
    const nextType = JSON.stringify(next.type);
    if (prevType !== nextType) {
      violations.push(`${location}: type changed from ${prevType} to ${nextType}`);
    }
  }
  if (previous.enum !== undefined) {
    if (next.enum === undefined) {
      violations.push(`${location}: closed enum was widened or removed`);
    } else {
      const prevSet = new Set(previous.enum);
      const nextSet = new Set(next.enum);
      for (const item of previous.enum) {
        if (!nextSet.has(item)) {
          violations.push(
            `${location}: closed enum removed value ${JSON.stringify(item)}`,
          );
        }
      }
      for (const item of next.enum) {
        if (!prevSet.has(item)) {
          violations.push(
            `${location}: closed enum added value ${JSON.stringify(item)} (requires major bump)`,
          );
        }
      }
    }
  }
  if (previous['x-devkit-open-enum'] !== undefined) {
    const nextOpen = next['x-devkit-open-enum'];
    if (nextOpen === undefined) {
      violations.push(`${location}: open enum marker was removed`);
    } else {
      const nextSet = new Set(nextOpen);
      for (const item of previous['x-devkit-open-enum']) {
        if (!nextSet.has(item)) {
          violations.push(`${location}: open enum removed value ${JSON.stringify(item)}`);
        }
      }
    }
  }
  if (previous.properties !== undefined) {
    const nextProps = next.properties ?? {};
    for (const [key, prevProp] of Object.entries(previous.properties)) {
      const nextProp = nextProps[key];
      if (nextProp === undefined) {
        violations.push(`${location}.${key}: property was removed`);
      } else {
        violations.push(
          ...checkReaderSchemaEvolution(prevProp, nextProp, `${location}.${key}`),
        );
      }
    }
  }
  if (previous.required !== undefined) {
    const nextRequired = new Set(next.required ?? []);
    for (const key of previous.required) {
      if (!nextRequired.has(key)) {
        violations.push(
          `${location}.${key}: previously required property is no longer required`,
        );
      }
    }
  }
  if (previous.items !== undefined && next.items !== undefined) {
    violations.push(
      ...checkReaderSchemaEvolution(previous.items, next.items, `${location}[]`),
    );
  }
  if (previous.anyOf !== undefined && next.anyOf !== undefined) {
    for (let index = 0; index < previous.anyOf.length; index += 1) {
      const prevBranch = previous.anyOf[index];
      const nextBranch = next.anyOf[index];
      if (prevBranch !== undefined && nextBranch === undefined) {
        violations.push(`${location}: union branch ${index} was removed`);
      } else if (prevBranch !== undefined && nextBranch !== undefined) {
        violations.push(
          ...checkReaderSchemaEvolution(prevBranch, nextBranch, `${location}|${index}`),
        );
      }
    }
  }
  return violations;
}
