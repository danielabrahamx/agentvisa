import canonicalize from 'canonicalize';

export const APPROVAL_LIMITS = Object.freeze({
  intentBytes: 8000,
  challengeBytes: 10000,
  tokenBytes: 16384,
  envelopeBytes: 24000,
  originBytes: 512,
  argsDepth: 16,
  wireDepth: 20
});
const encoder = new TextEncoder();
export const canonicalBytes = value => encoder.encode(canonicalize(cloneJson(value))).length;

function isPlainRecord(value) {
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null || prototype === Object.prototype) return true;
  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  return Object.getPrototypeOf(prototype) === null && typeof constructor === 'function'
    && Object.getOwnPropertyDescriptor(constructor, 'prototype')?.value === prototype
    && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object);
}

export function cloneJson(value, maximum = Infinity) {
  const ancestors = new Set();
  function visit(node, depth) {
    if (depth > maximum) throw new Error('Approval nesting limit exceeded');
    if (node === null || typeof node === 'boolean') return node;
    if (typeof node === 'string') {
      if (!node.isWellFormed()) throw new Error('JSON strings must contain valid Unicode');
      return node;
    }
    if (typeof node === 'number' && Number.isFinite(node)) return node;
    if (typeof node !== 'object') throw new Error('Value must be JSON');
    const array = Array.isArray(node);
    if (!array && !isPlainRecord(node)) throw new Error('JSON objects must be plain records');
    if (ancestors.has(node)) throw new Error('JSON must not contain cycles');
    ancestors.add(node);
    const keys = Reflect.ownKeys(node);
    if (array && keys.length !== node.length + 1) throw new Error('JSON arrays must contain only dense indexed elements');
    const result = array ? [] : {};
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string') throw new Error('JSON keys must be strings');
      if (!key.isWellFormed()) throw new Error('JSON keys must contain valid Unicode');
      if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= node.length)) throw new Error('JSON arrays must contain only dense indexed elements');
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('JSON members must be enumerable data properties');
      Object.defineProperty(result, key, { value: visit(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    ancestors.delete(node);
    return result;
  }
  return visit(value, 0);
}

export function assertJsonDepth(value, maximum = APPROVAL_LIMITS.wireDepth) {
  cloneJson(value, maximum);
}
