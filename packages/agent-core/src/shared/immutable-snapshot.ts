export function immutableSnapshot<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

function deepFreeze<T>(value: T): T {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return value;
  }
  for (const child of Reflect.ownKeys(value).map((key) => Reflect.get(value, key))) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}
