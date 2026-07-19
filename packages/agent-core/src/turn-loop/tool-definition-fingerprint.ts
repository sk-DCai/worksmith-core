const originalExecuteSources = new WeakMap<object, string>();

export function registerOriginalToolExecute(
  wrappedDefinition: object,
  originalExecute: (...args: never[]) => unknown
): void {
  originalExecuteSources.set(wrappedDefinition, String(originalExecute));
}

export function originalToolExecuteSource(definition: object): string | null {
  return originalExecuteSources.get(definition) ?? null;
}
