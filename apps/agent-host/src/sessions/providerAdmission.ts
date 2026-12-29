import { StructuredHostError } from "../errors.ts";

export function isRebindRequiredError(error: unknown): error is StructuredHostError {
  return error instanceof StructuredHostError && error.reason === "provider_rebind_required";
}

export function isProviderUnavailableAdmissionError(error: unknown): error is StructuredHostError {
  return (
    error instanceof StructuredHostError &&
    (error.reason === "provider_disabled" ||
      error.reason === "provider_updating" ||
      error.reason === "provider_rebind_required")
  );
}
