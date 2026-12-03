// Central runtime boundary and domain guard helpers: all `throw` statements in Pretext live here.

export function failRange(message: string): Modifies<{}, never> {
  throw new RangeError(message)
}

export function failError(message: string): Modifies<{}, never> {
  throw new Error(message)
}

export function checkOrThrow(condition: boolean, message: string): Modifies<{}, void> {
  if (!condition) throw new RangeError(message)
}

export function checkOrThrowError(condition: boolean, message: string): Modifies<{}, void> {
  if (!condition) throw new Error(message)
}
