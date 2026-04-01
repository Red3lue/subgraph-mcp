import { onRequest } from "firebase-functions/v2/https";
import express, { Request, Response } from "express";
import cors from "cors";
import { randomUUID } from "crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "./server.js";

const app = express();
app.use(express.json());
app.use(cors());

// Persists in the single warm instance (minInstances: 1, maxInstances: 1).
const activeSessions: Record<string, StreamableHTTPServerTransport> = {};

function resolveSession(req: Request): StreamableHTTPServerTransport | undefined {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  return sessionId ? activeSessions[sessionId] : undefined;
}

function rejectMissingSession(res: Response): void {
  res.status(400).send("Invalid or missing session ID");
}

app.post("/", async (req: Request, res: Response) => {
  const existingSession = resolveSession(req);

  if (existingSession) {
    await existingSession.handleRequest(req, res, req.body);
    return;
  }

  if (isInitializeRequest(req.body)) {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        activeSessions[sessionId] = transport;
      },
    });

    transport.onclose = () => {
      if (transport.sessionId) delete activeSessions[transport.sessionId];
    };

    await createMcpServer().connect(transport);
    await transport.handleRequest(req, res, req.body);
    return;
  }

  res.status(400).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Bad Request: No valid session" },
    id: null,
  });
});

app.get("/", async (req: Request, res: Response) => {
  const session = resolveSession(req);
  if (!session) { rejectMissingSession(res); return; }
  await session.handleRequest(req, res);
});

app.delete("/", async (req: Request, res: Response) => {
  const session = resolveSession(req);
  if (!session) { rejectMissingSession(res); return; }
  await session.handleRequest(req, res);
});

// NO app.listen() — Firebase Cloud Functions handles the HTTP listener.
export const mcp = onRequest(
  {
    minInstances: 1,   // always warm so activeSessions map survives between requests
    maxInstances: 1,   // all requests hit the same process — session map is valid
    concurrency: 80,
    timeoutSeconds: 3600,
    memory: "512MiB",
    region: "us-central1",
  },
  app
);
