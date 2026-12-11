import { hostAgents } from "./setup.ts";
import type { Config } from "./types.ts";

/** Delivery and Family chat share a selection. A work default never breaks a tie. */
export function briefSenderAgentId(config: Pick<Config, "agentId">, host: unknown): string | undefined {
  const { ids } = hostAgents(host);
  const chosen = config.agentId?.trim().toLowerCase();
  if (chosen) return ids.includes(chosen) ? chosen : undefined;
  return ids.length === 1 ? ids[0] : undefined;
}
