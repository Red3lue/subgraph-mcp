import { onRequest } from "firebase-functions/v2/https";
import express, { Request, Response } from "express";
import cors from "cors";
import { randomUUID } from "crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

// ── Config ────────────────────────────────────────────────────
const GRAPH_API_KEY = process.env.GRAPH_API_KEY ?? "";

const SUBGRAPH_URLS: Record<string, string> = {
  ethereum: `https://gateway.thegraph.com/api/${GRAPH_API_KEY}/subgraphs/id/5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV`,
  base: `https://gateway.thegraph.com/api/${GRAPH_API_KEY}/subgraphs/id/FUbEPQw1oMghy39fwWBFY5fE6MXPXZQtjncQy2cXdrNS`,
};

// ── GraphQL helper ────────────────────────────────────────────
async function querySubgraph(chain: string, query: string): Promise<unknown> {
  const url = SUBGRAPH_URLS[chain];
  if (!url) throw new Error(`Unsupported chain: ${chain}`);

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });

  if (!response.ok) {
    throw new Error(`The Graph returned HTTP ${response.status}`);
  }

  const json = (await response.json()) as { data?: unknown; errors?: unknown[] };

  if (json.errors?.length) {
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
  }

  return json.data;
}

// ── Tool result helpers ───────────────────────────────────────
function okResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ status: "ok", ...payload as object }) }] };
}

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ status: "error", message }) }] };
}

// ── MCP server factory ────────────────────────────────────────
function createMcpServer(): McpServer {
  const server = new McpServer({ name: "0g-defi-mcp", version: "1.0.0" });

  // ── Tool 1: get_eth_macro_price ───────────────────────────
  server.tool(
    "get_eth_macro_price",
    "Get the current ETH price in USD from a Uniswap V3 bundle on the given chain.",
    { chain: z.enum(["ethereum", "base"]).describe("Chain to query: 'ethereum' or 'base'") },
    async ({ chain }) => {
      try {
        const data = await querySubgraph(chain, `{ bundles(first: 1) { ethPriceUSD } }`) as { bundles: { ethPriceUSD: string }[] };
        const ethPriceUSD = data.bundles[0]?.ethPriceUSD ?? "0";
        return okResult({ ethPriceUSD });
      } catch (err) {
        return errorResult((err as Error).message);
      }
    }
  );

  // ── Tool 2: get_pool_volume ───────────────────────────────
  server.tool(
    "get_pool_volume",
    "Get 24h volume and TVL for a Uniswap V3 pool. Always pass pool addresses in lowercase.",
    {
      poolAddress: z.string().describe("Pool contract address (lowercase)"),
      chain: z.enum(["ethereum", "base"]).describe("Chain where the pool lives"),
    },
    async ({ poolAddress, chain }) => {
      try {
        const addr = poolAddress.toLowerCase();
        const data = await querySubgraph(
          chain,
          `{
            pool(id: "${addr}") {
              volumeUSD
              totalValueLockedUSD
              token0 { symbol }
              token1 { symbol }
              feeTier
            }
          }`
        ) as { pool: unknown };

        if (!data.pool) return errorResult(`Pool ${addr} not found on ${chain}`);
        return okResult({ pool: data.pool });
      } catch (err) {
        return errorResult((err as Error).message);
      }
    }
  );

  // ── Tool 3: get_whale_movements ───────────────────────────
  server.tool(
    "get_whale_movements",
    "Fetch the 10 most recent large swaps in a Uniswap V3 pool above a USD threshold.",
    {
      poolAddress: z.string().describe("Pool contract address (lowercase)"),
      chain: z.enum(["ethereum", "base"]).describe("Chain where the pool lives"),
      minAmountUSD: z.string().describe("Minimum swap size in USD, e.g. '50000'"),
    },
    async ({ poolAddress, chain, minAmountUSD }) => {
      try {
        const addr = poolAddress.toLowerCase();
        const data = await querySubgraph(
          chain,
          `{
            swaps(
              where: { pool: "${addr}", amountUSD_gt: "${minAmountUSD}" }
              orderBy: timestamp
              orderDirection: desc
              first: 10
            ) {
              timestamp
              amountUSD
              amount0
              amount1
              sender
            }
          }`
        ) as { swaps: unknown[] };

        return okResult({ swaps: data.swaps ?? [] });
      } catch (err) {
        return errorResult((err as Error).message);
      }
    }
  );

  return server;
}

// ── Express app ───────────────────────────────────────────────
const app = express();
app.use(express.json());
app.use(cors());

// Session map — persists in the single warm instance
const transports: Record<string, StreamableHTTPServerTransport> = {};

// ── POST / — handles all JSON-RPC messages ────────────────────
app.post("/", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (sessionId && transports[sessionId]) {
    await transports[sessionId].handleRequest(req, res, req.body);
    return;
  }

  if (!sessionId && isInitializeRequest(req.body)) {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        transports[sid] = transport;
      },
    });

    transport.onclose = () => {
      if (transport.sessionId) delete transports[transport.sessionId];
    };

    const server = createMcpServer();
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    return;
  }

  res.status(400).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Bad Request: No valid session" },
    id: null,
  });
});

// ── GET / — SSE stream for server-to-client notifications ─────
app.get("/", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send("Invalid or missing session ID");
    return;
  }
  await transports[sessionId].handleRequest(req, res);
});

// ── DELETE / — session termination ───────────────────────────
app.delete("/", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send("Invalid or missing session ID");
    return;
  }
  await transports[sessionId].handleRequest(req, res);
});

// ── Export as Firebase Cloud Function v2 ─────────────────────
// NO app.listen() — Firebase handles the HTTP listener
export const mcp = onRequest(
  {
    minInstances: 1,
    maxInstances: 1,
    concurrency: 80,
    timeoutSeconds: 3600,
    memory: "512MiB",
    region: "us-central1",
  },
  app
);
