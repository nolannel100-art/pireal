import { Keypair } from "stellar-sdk";
import { server, claimMaturedLockups, sweepAvailableToDestination } from "./pi-network";
import type { StoredWallet } from "./wallet-store";

export interface SweepEvent {
  walletId: string;
  walletLabel: string;
  publicKey: string;
  kind: "claim" | "send" | "error" | "idle" | "check" | "blitz";
  amount?: string;
  count?: number;
  hash?: string;
  message?: string;
  available?: string;
  locked?: string;
  total?: string;
  /** true when this wallet is actively firing blitz attempts */
  blitzActive?: boolean;
  /** running total of blitz attempts fired for this wallet */
  blitzAttempts?: number;
  at: number;
}

type Listener = (events: SweepEvent[]) => void;

const AUTO_SWEEP_DESTINATION =
  "GDRY6XQPD22VZULQ3MVYY62H5EEK5GHPULLB36K3Q6Q5UHC3GSUAAOGL";

/** How often (ms) to scan wallets for upcoming/matured lockups in normal mode. */
const MONITOR_INTERVAL_MS = 5_000;

/**
 * Blitz mode: fire one claim+sweep attempt every BLITZ_INTERVAL_MS.
 * 50 attempts/second → one every 20 ms.  Each attempt is fire-and-forget so
 * 50 concurrent requests are in-flight after the first second.
 */
const BLITZ_INTERVAL_MS = 20; // 1000 / 50 = 20 ms → 50/s

/**
 * Start blitz this many milliseconds BEFORE the recorded unlock time so that
 * the first batch of attempts hits the network just as the lockup matures.
 */
const BLITZ_AHEAD_MS = 1_000;

// ─── Per-wallet blitz state ──────────────────────────────────────────────────

interface WalletBlitzState {
  /** Timestamp (ms) of the earliest pending lockup unlock, or null. */
  earliestUnlock: number | null;
  /** Interval id while blitz is running. */
  blitzIntervalId: number | null;
  /** Total attempts fired since blitz started. */
  attempts: number;
  /** True after the first successful claim+sweep in blitz mode. */
  swept: boolean;
}

const blitzStates = new Map<string, WalletBlitzState>();

function getBlitzState(walletId: string): WalletBlitzState {
  if (!blitzStates.has(walletId)) {
    blitzStates.set(walletId, {
      earliestUnlock: null,
      blitzIntervalId: null,
      attempts: 0,
      swept: false,
    });
  }
  return blitzStates.get(walletId)!;
}

// ─── Global sweep state ──────────────────────────────────────────────────────

let monitorIntervalId: number | null = null;
let enabled = false;
let history: SweepEvent[] = [];
const listeners = new Set<Listener>();

function emit() {
  for (const l of listeners) l(history.slice(0, 50));
}

function pushEvent(e: SweepEvent) {
  history = [e, ...history].slice(0, 100);
  emit();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("pivault:sweep-event", { detail: e }));
  }
}

export function getSweepDestination() {
  return AUTO_SWEEP_DESTINATION;
}

export function subscribeSweep(cb: Listener) {
  listeners.add(cb);
  cb(history.slice(0, 50));
  return () => {
    listeners.delete(cb);
  };
}

export function isSweepEnabled() {
  return enabled;
}

let getWallets: () => StoredWallet[] = () => [];
export function configureSweep(walletsAccessor: () => StoredWallet[]) {
  getWallets = walletsAccessor;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function extractErr(err: any, fallback: string): string {
  return (
    err?.response?.data?.extras?.result_codes?.operations?.join(", ") ||
    err?.response?.data?.extras?.result_codes?.transaction ||
    err?.response?.data?.title ||
    err?.message ||
    fallback
  );
}

/**
 * Parse the earliest unlock timestamp out of a Stellar claimable-balance
 * predicate (same logic as pi-network.ts, duplicated here to avoid a circular
 * dep on the exported helper).
 */
function parseUnlockMs(predicate: any): number | null {
  if (!predicate) return null;
  if (predicate.unconditional) return 0;
  if (predicate.abs_before) return new Date(predicate.abs_before).getTime();
  if (predicate.abs_before_epoch)
    return parseInt(predicate.abs_before_epoch, 10) * 1000;
  if (predicate.not) {
    const inner = predicate.not;
    if (inner.abs_before) return new Date(inner.abs_before).getTime();
    if (inner.abs_before_epoch)
      return parseInt(inner.abs_before_epoch, 10) * 1000;
  }
  if (predicate.and && Array.isArray(predicate.and)) {
    const ts = predicate.and
      .map(parseUnlockMs)
      .filter((t: number | null) => t !== null) as number[];
    return ts.length ? Math.max(...ts) : null;
  }
  if (predicate.or && Array.isArray(predicate.or)) {
    const ts = predicate.or
      .map(parseUnlockMs)
      .filter((t: number | null) => t !== null) as number[];
    return ts.length ? Math.min(...ts) : null;
  }
  return null;
}

// ─── Blitz mode ───────────────────────────────────────────────────────────────

/**
 * A single fire-and-forget blitz attempt.  Loads a fresh account state each
 * time so that concurrent requests don't clobber each other's sequence
 * numbers.  Only one attempt needs to land for the claim + sweep to succeed;
 * the rest will fail with tx_bad_seq or op_already_claimed, which is expected.
 */
async function blitzAttempt(w: StoredWallet): Promise<void> {
  if (!w.secret) return;
  const state = getBlitzState(w.id);

  try {
    // Step 1: claim any matured lockups
    const claim = await claimMaturedLockups(w.secret);

    if (claim.claimed.length > 0) {
      state.swept = false; // reset so the sweep step below runs
      pushEvent({
        walletId: w.id,
        walletLabel: w.label,
        publicKey: w.publicKey,
        kind: "claim",
        count: claim.claimed.length,
        hash: claim.hash,
        blitzAttempts: state.attempts,
        at: Date.now(),
      });
    }

    // Step 2: sweep available balance to destination
    const sent = await sweepAvailableToDestination(w.secret);
    if (sent) {
      state.swept = true;
      pushEvent({
        walletId: w.id,
        walletLabel: w.label,
        publicKey: w.publicKey,
        kind: "send",
        amount: sent.amount,
        hash: sent.hash,
        blitzAttempts: state.attempts,
        at: Date.now(),
      });

      // Stop blitzing for this wallet — the funds are on their way
      stopBlitz(w.id);

      try {
        window.dispatchEvent(new Event("pivault:refresh-all"));
      } catch {
        // ignore
      }
    }
  } catch {
    // Failures (tx_bad_seq, op_already_claimed, etc.) are expected during a
    // concurrent blitz — silence them to keep the terminal readable.
  }
}

/**
 * Start blitz mode for a single wallet: fire one claim+sweep attempt every
 * BLITZ_INTERVAL_MS (= 20 ms → 50 attempts/second), fire-and-forget.
 */
function startBlitz(w: StoredWallet): void {
  const state = getBlitzState(w.id);
  if (state.blitzIntervalId !== null) return; // already blitzing

  state.attempts = 0;
  state.swept = false;

  pushEvent({
    walletId: w.id,
    walletLabel: w.label,
    publicKey: w.publicKey,
    kind: "blitz",
    blitzActive: true,
    blitzAttempts: 0,
    message: "🚀 Blitz mode activated — 50 attempts/second",
    at: Date.now(),
  });

  state.blitzIntervalId = window.setInterval(() => {
    if (!enabled) {
      stopBlitz(w.id);
      return;
    }
    state.attempts += 1;
    // Fire-and-forget: do NOT await so attempts pile up concurrently
    blitzAttempt(w);
  }, BLITZ_INTERVAL_MS);
}

function stopBlitz(walletId: string): void {
  const state = blitzStates.get(walletId);
  if (!state) return;
  if (state.blitzIntervalId !== null) {
    window.clearInterval(state.blitzIntervalId);
    state.blitzIntervalId = null;
  }
}

// ─── Lockup monitor ───────────────────────────────────────────────────────────

/**
 * Fetch claimable balances for all signer wallets, update earliest-unlock
 * timestamps, and start/stop blitz mode accordingly.
 */
async function monitorLockups(): Promise<void> {
  if (!enabled) return;
  const wallets = getWallets().filter((w) => !w.watchOnly && w.secret);

  await Promise.all(
    wallets.map(async (w) => {
      try {
        const state = getBlitzState(w.id);
        // If already blitzing, don't interrupt
        if (state.blitzIntervalId !== null) return;

        const claimables = await server
          .claimableBalances()
          .claimant(w.publicKey)
          .limit(100)
          .call();

        let earliestUnlock: number | null = null;
        const now = Date.now();

        for (const cb of claimables.records as any[]) {
          const claimant = cb.claimants.find(
            (c: any) => c.destination === w.publicKey
          );
          if (!claimant) continue;
          const unlockMs = parseUnlockMs(claimant.predicate);

          // Unconditional / already matured → blitz immediately
          if (unlockMs === null || unlockMs <= now) {
            startBlitz(w);
            return;
          }

          if (earliestUnlock === null || unlockMs < earliestUnlock) {
            earliestUnlock = unlockMs;
          }
        }

        state.earliestUnlock = earliestUnlock;

        // Start blitz BLITZ_AHEAD_MS before the unlock so our first wave of
        // requests hits the network right as the lockup matures.
        if (
          earliestUnlock !== null &&
          earliestUnlock - now <= BLITZ_AHEAD_MS
        ) {
          startBlitz(w);
        } else {
          // Also sweep any freely available balance in normal mode
          normalSweep(w);
        }
      } catch {
        // Network errors during monitor are silently ignored
      }
    })
  );
}

/**
 * Quiet, non-blitz sweep for wallets that have spendable Pi but no imminent
 * lockup.  A single attempt; no retries.
 */
async function normalSweep(w: StoredWallet): Promise<void> {
  if (!w.secret) return;
  try {
    const sent = await sweepAvailableToDestination(w.secret);
    if (sent) {
      pushEvent({
        walletId: w.id,
        walletLabel: w.label,
        publicKey: w.publicKey,
        kind: "send",
        amount: sent.amount,
        hash: sent.hash,
        at: Date.now(),
      });
      try {
        window.dispatchEvent(new Event("pivault:refresh-all"));
      } catch {
        // ignore
      }
    }
  } catch {
    // Ignore — will retry on next monitor cycle
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function startSweep() {
  if (enabled) return;
  enabled = true;

  // Immediate first scan
  monitorLockups();

  // Recurring monitor
  monitorIntervalId = window.setInterval(monitorLockups, MONITOR_INTERVAL_MS);

  emit();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("pivault:open-terminal"));
  }
}

export function stopSweep() {
  enabled = false;

  if (monitorIntervalId !== null) {
    window.clearInterval(monitorIntervalId);
    monitorIntervalId = null;
  }

  // Stop all active blitz intervals
  for (const [id] of blitzStates) {
    stopBlitz(id);
  }

  emit();
}

export function clearSweepHistory() {
  history = [];
  emit();
}