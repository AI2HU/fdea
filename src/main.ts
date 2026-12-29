import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createProductionService } from "./composition.js";
import { createServer } from "./server/createServer.js";
import { elicitationChannel } from "./server/elicitation.js";
import { approvalCommand, terminalInstruction } from "./terminalUser.js";

export const runMcpServer = async (): Promise<void> => {
  const server = createServer(createProductionService(), (mcp, extra) =>
    elicitationChannel(mcp, extra, (question) =>
      terminalInstruction(approvalCommand(question.tool, question.project_id)),
    ),
  );
  await server.connect(new StdioServerTransport());
};
