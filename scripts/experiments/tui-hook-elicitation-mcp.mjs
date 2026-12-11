// Synthetic stdio MCP tool; logs both sides of elicitation/create including its wire ID.
import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const log = (event, data) => appendFileSync(
  process.argv[2], JSON.stringify({ at: Date.now(), event, data }) + '\n',
);
class LoggedTransport extends StdioServerTransport {
  elicitationIds = new Set();
  async start() {
    const receive = this.onmessage;
    this.onmessage = (message) => {
      if (this.elicitationIds.has(message.id) && !message.method)
        log('elicitation-wire-response', message);
      return receive?.(message);
    };
    await super.start();
  }
  async send(message) {
    if (message.method === 'elicitation/create') {
      this.elicitationIds.add(message.id);
      log('elicitation-wire-request', message);
    }
    await super.send(message);
  }
}
const mcp = new McpServer({ name: 'ccdt-hook-fixture', version: '1.0.0' });
mcp.registerTool('form', { description: 'Ask for two synthetic fixture fields' }, async () => {
  const params = {
    mode: 'form',
    message: 'CCDT fixture form: enter a label and choose a flag.',
    requestedSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', title: 'Fixture label' },
        flag: { type: 'boolean', title: 'Fixture flag' },
      },
      required: ['label', 'flag'],
    },
  };
  try {
    log('client-capabilities', mcp.server.getClientCapabilities());
    const result = await mcp.server.elicitInput(params, { timeout: 25_000 });
    log('elicitation-result', result);
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    log('elicitation-error', String(error));
    return { isError: true, content: [{ type: 'text', text: String(error) }] };
  }
});
await mcp.connect(new LoggedTransport());
