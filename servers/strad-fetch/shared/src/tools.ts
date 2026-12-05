import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ClientFactory, StrategyConfigFactory } from './server.js';
import { scrapeTool } from './tools/scrape.js';
import { readDocumentTool, type ReadDocumentDeps } from './tools/read-document.js';
import { defaultRoutes } from './documents/fetch-document.js';

export function createRegisterTools(
  clientFactory: ClientFactory,
  strategyConfigFactory: StrategyConfigFactory,
  documentDeps?: ReadDocumentDeps
) {
  return (server: Server) => {
    // Create tool instances
    // `read_document` reads the BrightData key the scrape strategies read, and
    // as lazily: per call, so a key seeded after boot is picked up.
    const tools = [
      scrapeTool(server, clientFactory, strategyConfigFactory),
      readDocumentTool(
        documentDeps ?? { routes: () => defaultRoutes(process.env.BRIGHTDATA_API_KEY) }
      ),
    ];

    // Register tool definitions
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...('annotations' in tool ? { annotations: tool.annotations } : {}),
      })),
    }));

    // Register tool handlers
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;

      const tool = tools.find((t) => t.name === name);
      if (!tool) {
        throw new Error(`Unknown tool: ${name}`);
      }

      return await tool.handler(args, extra?.signal);
    });
  };
}
