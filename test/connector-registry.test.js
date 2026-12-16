const test = require('node:test');
const assert = require('node:assert/strict');
const {
  listConnectors,
  getConnector,
  getConnectorTool,
  requiresApprovalForTool,
  validateConnectorContract
} = require('../lib/connector-registry.js');
const { MuseHubConnectors } = require('../lib/hub-connectors.js');

test('ConnectorRegistry: todos os conectores seguem contrato válido e respeitam ordem de prioridade', () => {
  const list = listConnectors();
  assert.equal(list.length, 4);
  assert.deepEqual(list.map((c) => c.id), ['microsoft', 'google', 'github', 'meta']);
  for (const conn of list) {
    assert.equal(validateConnectorContract(conn), true, `Contrato inválido em ${conn.id}`);
  }
});

test('ConnectorRegistry: leitura não exige aprovação, envio/escrita sensível exige aprovação', () => {
  assert.equal(requiresApprovalForTool('microsoft', 'outlook.list_events'), false);
  assert.equal(requiresApprovalForTool('microsoft', 'outlook.list_inbox'), false);
  assert.equal(requiresApprovalForTool('microsoft', 'outlook.create_draft'), true);
  assert.equal(requiresApprovalForTool('microsoft', 'outlook.send_mail'), true);
  assert.equal(requiresApprovalForTool('microsoft', 'outlook.create_event'), true);
  assert.equal(requiresApprovalForTool('google', 'gcal.list_events'), false);
  assert.equal(requiresApprovalForTool('google', 'gcal.create_event'), true);
  assert.equal(requiresApprovalForTool('google', 'gmail.list_inbox'), false);
  assert.equal(requiresApprovalForTool('google', 'gmail.create_draft'), true);
  assert.equal(requiresApprovalForTool('google', 'gmail.send_mail'), true);
  // Fail-closed para ferramenta desconhecida
  assert.equal(requiresApprovalForTool('microsoft', 'outlook.delete_all'), true);
  assert.equal(getConnectorTool('microsoft', 'outlook.list_events').kind, 'read');
  assert.equal(getConnector('microsoft').minScopes.includes('Mail.Read'), true);
  assert.equal(getConnector('microsoft').minScopes.includes('Mail.ReadWrite'), false);
});

test('MuseHubConnectors: bloqueia escrita sensível sem aprovação e degrada se tabela não existir', async () => {
  const fakeSync = {
    user: { id: 'u-fake' },
    config: { url: 'https://example.supabase.co', publishableKey: 'pk-fake' },
    supabase: {
      auth: { getSession: async () => ({ data: { session: { access_token: 'jwt-fake' } } }) },
      from() {
        return {
          select() {
            return {
              eq: async () => ({ data: null, error: { code: '42P01', message: 'relation "public.oauth_connections" does not exist' } })
            };
          }
        };
      }
    }
  };

  const connectors = new MuseHubConnectors(fakeSync);
  const listed = await connectors.listConnections();
  assert.equal(listed.ok, true);
  assert.equal(listed.schemaPending, true);
  assert.equal(listed.connections.length, 4);
  // Nenhum campo de token jamais aparece na lista devolvida ao renderer
  for (const c of listed.connections) {
    assert.equal('access_token' in c, false);
    assert.equal('refresh_token' in c, false);
  }

  const blocked = await connectors.invokeTool('google', 'gmail.send_mail', { toEmail: 'a@b.com' }, { approvalId: '' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.requiresApproval, true);

  const disabledOutlook = await connectors.invokeTool('microsoft', 'outlook.send_mail', { toEmail: 'a@b.com' }, { approvalId: '00000000-0000-0000-0000-000000000001' });
  assert.equal(disabledOutlook.ok, false);
});
