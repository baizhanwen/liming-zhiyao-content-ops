import assert from "node:assert/strict";
import test from "node:test";

test("organization roles include admin, technician, and member while project role stays member", async () => {
  const { organizationRoles, projectRoles } = await import("../lib/authorization.ts");
  assert.deepEqual([...organizationRoles], ["admin", "technician", "member"]);
  assert.deepEqual([...projectRoles], ["member"]);
});
test('explicit model allowlists reject unsupported provider or model', async () => {
  const { modelPolicyError } = await import('../lib/model-policy.ts');
  assert.equal(modelPolicyError({ provider: 'deepseek', model: 'deepseek-chat' }), null);
  assert.match(modelPolicyError({ provider: 'deepseek', model: 'deepseek-chat', allowedProviders: 'openai-compatible' }) ?? '', /提供方/);
  assert.match(modelPolicyError({ provider: 'deepseek', model: 'deepseek-chat', allowedModels: 'deepseek-reasoner' }) ?? '', /模型/);
  assert.equal(modelPolicyError({ provider: 'deepseek', model: 'deepseek-chat', allowedProviders: ' DeepSeek ', allowedModels: 'deepseek-chat' }), null);
});
