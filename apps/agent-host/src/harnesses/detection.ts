import type { ProviderStatus } from "@suco/protocol";

export function describeProviderStatus(status: ProviderStatus): string {
  switch (status.state) {
    case "not_installed":
    case "not_logged_in":
      return `${status.state}: ${status.message}`;
    case "version_too_old":
      return `version ${status.version} is older than ${status.minimum}`;
    case "error":
      return status.message;
    default:
      return status.state;
  }
}

// Only account probes supply evidence. A timeout running --version, checking a path or
// draining sessions must never opt a provider into automatic detection.
export type DetectionResult =
  | Exclude<ProviderStatus, { state: "error" }>
  | (Extract<ProviderStatus, { state: "error" }> & { transient?: true });

const AUTH_FAILURE =
  /\b(?:(?:invalid|expired)[_ -](?:(?:refresh|access)[_ -])?(?:grant|token|client|credentials?)|revoked|unauthori[sz]ed|unauthenticated|auth(?:entication)?\s+required|forbidden|access[_ -]denied|(?:token|credentials?)[_ -](?:(?:is|are|has|have) )?(?:expired|invalid|revoked)|not (?:signed|logged) in)\b/i;
const NETWORK_FAILURE =
  /\b(?:context deadline exceeded|connection (?:refused|reset|timed out)|network is unreachable|no route to host|no such host|temporary failure in name resolution|i\/o timeout|TLS handshake timeout|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|(?:initialize|account\/read) timed out)\b/i;

export function isTransientDetectionFailure(diagnostic: string, transientEvidence = false): boolean {
  return !AUTH_FAILURE.test(diagnostic) && (transientEvidence || NETWORK_FAILURE.test(diagnostic));
}

/** The diagnostic is private to the adapter. Never copy raw login output into a snapshot. */
export function accountCheckError(
  message: string,
  at: number,
  diagnostic = message,
  transientEvidence = false,
): DetectionResult {
  return {
    state: "error",
    message,
    at,
    ...(isTransientDetectionFailure(diagnostic, transientEvidence) ? { transient: true } : {}),
  };
}

export function publicStatus(result: DetectionResult): ProviderStatus {
  return result.state === "error" ? { state: "error", message: result.message, at: result.at } : result;
}

export class DiscoveryError extends Error {
  readonly transient: boolean;

  constructor(message: string, options: { transient?: boolean; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "DiscoveryError";
    this.transient = options.transient === true;
  }
}

/** The diagnostic is private to the adapter. Never copy raw auth/transport output into `message` if unsafe. */
export function discoveryCheckError(
  message: string,
  diagnostic = message,
  transientEvidence = false,
  cause?: unknown,
): DiscoveryError {
  return new DiscoveryError(message, {
    transient: isTransientDetectionFailure(diagnostic, transientEvidence),
    cause,
  });
}

export function isTransientDiscoveryError(error: unknown): boolean {
  return error instanceof DiscoveryError && error.transient;
}
