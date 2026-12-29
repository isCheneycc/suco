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
  /\b(?:(?:invalid|expired)[_ -](?:(?:refresh|access)[_ -])?(?:grant|token|client|credentials?)|revoked|unauthori[sz]ed|forbidden|access[_ -]denied|(?:token|credentials?)[_ -](?:(?:is|are|has|have) )?(?:expired|invalid|revoked)|not (?:signed|logged) in)\b/i;
const NETWORK_FAILURE =
  /\b(?:context deadline exceeded|connection (?:refused|reset|timed out)|network is unreachable|no route to host|no such host|temporary failure in name resolution|i\/o timeout|TLS handshake timeout|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|(?:initialize|account\/read) timed out)\b/i;

export function isTransientDetectionFailure(diagnostic: string, timedOut = false): boolean {
  return !AUTH_FAILURE.test(diagnostic) && (timedOut || NETWORK_FAILURE.test(diagnostic));
}

/** The diagnostic is private to the adapter. Never copy raw login output into a snapshot. */
export function accountCheckError(
  message: string,
  at: number,
  diagnostic = message,
  timedOut = false,
): DetectionResult {
  return {
    state: "error",
    message,
    at,
    ...(isTransientDetectionFailure(diagnostic, timedOut) ? { transient: true } : {}),
  };
}

export function publicStatus(result: DetectionResult): ProviderStatus {
  return result.state === "error" ? { state: "error", message: result.message, at: result.at } : result;
}
