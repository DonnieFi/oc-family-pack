import type { DeliveryOutcome, DeliveryTarget, DiscordMessage } from "./discord-delivery.ts";
import type { DeliveryKind, DeliveryLogRow } from "./store.ts";

export type Deliver = (target: DeliveryTarget, messages: readonly DiscordMessage[], key: string) => Promise<DeliveryOutcome>;

export function deliveryRow(key: string, kind: DeliveryKind, target: string, outcome: DeliveryOutcome, targetKind: "member" | "channel" = kind === "alert" ? "member" : "channel"): DeliveryLogRow {
  const base = { deliveryKey: key, kind, target, targetKind };
  switch (outcome.status) {
    case "sent":
      return { ...base, status: "sent", receiptJson: JSON.stringify(outcome.receipt) };
    case "partial":
      return { ...base, status: "partial", errorKind: outcome.errorKind, errorDetail: outcome.detail, receiptJson: JSON.stringify(outcome.receipt) };
    case "claimed":
      // The host already holds this key: sent before, in flight, or lost in a crash mid-send.
      return { ...base, status: "unknown", errorKind: "other", errorDetail: "host already holds this delivery key (claimed)" };
    default:
      return { ...base, status: outcome.status, errorKind: outcome.errorKind, errorDetail: outcome.detail };
  }
}

export function pollDelivery<T extends { config: { demo: boolean }; log: (line: string) => void }>(
  name: string, deps: T, run: (deps: T, now: number) => Promise<void>, now: () => number,
): () => void {
  if (deps.config.demo) return () => {};
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await run(deps, now());
    } catch (error) {
      deps.log(`oc-family-pack: ${name} tick failed: ${error instanceof Error ? error.name : "error"}`);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
