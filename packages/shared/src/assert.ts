/** Exhaustiveness check for discriminated unions: a compile error when a case is left unhandled. */
export function assertNever(value: never, message = "unexpected value"): never {
  throw new Error(`${message}: ${JSON.stringify(value)}`);
}
