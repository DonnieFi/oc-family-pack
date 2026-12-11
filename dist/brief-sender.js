import { hostAgents } from "./setup.js";
/** Delivery and Family chat share a selection. A work default never breaks a tie. */
export function briefSenderAgentId(config, host) {
    const { ids } = hostAgents(host);
    const chosen = config.agentId?.trim().toLowerCase();
    if (chosen)
        return ids.includes(chosen) ? chosen : undefined;
    return ids.length === 1 ? ids[0] : undefined;
}
