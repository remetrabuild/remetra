export interface GateOptions {
  /** How long to wait for the app to start the Remetra SDK before refusing, in milliseconds. Default 15000. */
  graceMs?: number;
  /** How often to re-check after a refusal or an unreachable network, in milliseconds. Default 60000. */
  retryMs?: number;
}
/** Thrown by a protected package when the app has no funded Remetra account. `code` is 'REMETRA_GATE'. */
export class RemetraGateError extends Error { code: 'REMETRA_GATE'; package: string; reason: string; }
/** Returns the exports so they only run for apps with a funded Remetra account, and meter themselves. */
export function protect<T extends object>(name: string, target: T, options?: GateOptions): T;
/** Resolves once the app is confirmed as funded; rejects with RemetraGateError if it is not. */
export function ready(name: string, options?: GateOptions): Promise<true>;
/** The current verdict for a package, or null if it has not been protected in this process. */
export function status(name: string): { state: 'pending' | 'allowed' | 'denied'; reason: string } | null;
