import assert from "node:assert/strict";
import { test } from "node:test";
import { briefSenderAgentId } from "./brief-sender.ts";

test("chat and delivery need a household selection on shared fleets", () => {
  for (const agents of [
    { list: [{ id: "work", default: true }, { id: "family" }] },
    { entries: { work: {}, family: {} }, defaults: { systemAgent: { agentId: "work" } } },
  ]) {
    const host = { agents, bindings: [{ agentId: "work", match: { channel: "discord" } }] };
    assert.equal(briefSenderAgentId({}, host), undefined);
    assert.equal(briefSenderAgentId({ agentId: "Family" }, host), "family");
    assert.equal(briefSenderAgentId({ agentId: "gone" }, host), undefined);
  }
  assert.equal(briefSenderAgentId({}, { agents: { entries: {} } }), undefined);
  assert.equal(briefSenderAgentId({}, { agents: { entries: { family: {} } } }), "family");
  assert.equal(briefSenderAgentId({}, {}), "main");
});
