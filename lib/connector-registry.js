'use strict';

/**
 * Contrato declarativo dos conectores OAuth do Hub (Fase 2).
 * Cada conector declara:
 * - id, name, description, priority, statusLabel
 * - minScopes (escopos mínimos OAuth2)
 * - readTools (somente leitura, approvalLevel: 'none')
 * - writeTools (escrita, com approvalLevel explícito: 'optional' | 'required')
 */
const CONNECTOR_REGISTRY = {
  microsoft: {
    id: 'microsoft',
    name: 'Outlook 365 (Microsoft Graph)',
    description: 'E-mail corporativo, agenda e contatos via Microsoft Graph (com fallback mailto:).',
    priority: 1,
    implemented: true,
    minScopes: [
      'openid',
      'profile',
      'email',
      'offline_access',
      'User.Read',
      'Mail.ReadWrite',
      'Mail.Send',
      'Calendars.ReadWrite',
      'Contacts.Read'
    ],
    readTools: {
      'outlook.list_events': {
        description: 'Listar próximos compromissos da agenda do Outlook 365',
        approvalLevel: 'none'
      },
      'outlook.list_inbox': {
        description: 'Listar e-mails recentes da caixa de entrada',
        approvalLevel: 'none'
      },
      'outlook.search_contacts': {
        description: 'Buscar contatos corporativos no Outlook 365',
        approvalLevel: 'none'
      }
    },
    writeTools: {
      'outlook.create_draft': {
        description: 'Criar rascunho na pasta Rascunhos do Outlook 365 (não envia)',
        approvalLevel: 'optional'
      },
      'outlook.create_event': {
        description: 'Criar compromisso na agenda do Outlook 365',
        approvalLevel: 'required'
      },
      'outlook.send_mail': {
        description: 'Enviar e-mail pelo Outlook 365',
        approvalLevel: 'required'
      }
    }
  },
  google: {
    id: 'google',
    name: 'Google (Gmail & Calendar)',
    description: 'E-mail pessoal (Gmail) e agenda Google Calendar com aprovação antes de enviar.',
    priority: 2,
    implemented: true,
    minScopes: [
      'openid',
      'email',
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.compose',
      'https://www.googleapis.com/auth/gmail.send'
    ],
    readTools: {
      'gcal.list_events': {
        description: 'Listar eventos do Google Calendar',
        approvalLevel: 'none'
      },
      'gmail.list_inbox': {
        description: 'Listar e-mails recentes da caixa de entrada do Gmail',
        approvalLevel: 'none'
      }
    },
    writeTools: {
      'gmail.create_draft': {
        description: 'Criar rascunho no Gmail pessoal (não envia)',
        approvalLevel: 'optional'
      },
      'gmail.send_mail': {
        description: 'Enviar e-mail pelo Gmail pessoal',
        approvalLevel: 'required'
      },
      'gcal.create_event': {
        description: 'Criar evento no Google Calendar',
        approvalLevel: 'required'
      }
    }
  },
  github: {
    id: 'github',
    name: 'GitHub',
    description: 'Consulta de repositórios, issues e PRs; ações de escrita com aprovação.',
    priority: 3,
    implemented: false,
    minScopes: ['read:user', 'repo'],
    readTools: {
      'github.list_issues': {
        description: 'Listar issues abertas nos repositórios',
        approvalLevel: 'none'
      }
    },
    writeTools: {
      'github.create_issue': {
        description: 'Criar issue em repositório do GitHub',
        approvalLevel: 'required'
      }
    }
  },
  meta: {
    id: 'meta',
    name: 'Instagram / Facebook (Profissional)',
    description: 'Apenas contas profissionais dentro dos limites oficiais da API da Meta.',
    priority: 4,
    implemented: false,
    minScopes: ['instagram_basic', 'pages_show_list'],
    readTools: {
      'meta.list_media': {
        description: 'Listar publicações recentes da conta profissional',
        approvalLevel: 'none'
      }
    },
    writeTools: {
      'meta.publish_post': {
        description: 'Publicar conteúdo na conta profissional',
        approvalLevel: 'required'
      }
    }
  }
};

function getConnector(provider) {
  return CONNECTOR_REGISTRY[String(provider || '').toLowerCase()] || null;
}

function listConnectors() {
  return Object.values(CONNECTOR_REGISTRY).sort((a, b) => a.priority - b.priority);
}

function getConnectorTool(provider, toolName) {
  const conn = getConnector(provider);
  if (!conn) return null;
  if (conn.readTools[toolName]) {
    return { ...conn.readTools[toolName], name: toolName, kind: 'read', provider: conn.id };
  }
  if (conn.writeTools[toolName]) {
    return { ...conn.writeTools[toolName], name: toolName, kind: 'write', provider: conn.id };
  }
  return null;
}

function requiresApprovalForTool(provider, toolName) {
  const tool = getConnectorTool(provider, toolName);
  if (!tool) return true; // fail-closed para ferramentas desconhecidas
  return tool.kind === 'write' && tool.approvalLevel === 'required';
}

function validateConnectorContract(conn) {
  if (!conn || typeof conn !== 'object') return false;
  if (!conn.id || !conn.name || !conn.description) return false;
  if (!Array.isArray(conn.minScopes) || conn.minScopes.length === 0) return false;
  if (!conn.readTools || typeof conn.readTools !== 'object') return false;
  if (!conn.writeTools || typeof conn.writeTools !== 'object') return false;
  for (const t of Object.values(conn.readTools)) {
    if (t.approvalLevel !== 'none') return false;
  }
  for (const t of Object.values(conn.writeTools)) {
    if (!['optional', 'required'].includes(t.approvalLevel)) return false;
  }
  return true;
}

module.exports = {
  CONNECTOR_REGISTRY,
  getConnector,
  listConnectors,
  getConnectorTool,
  requiresApprovalForTool,
  validateConnectorContract
};
