import "dotenv/config";
import express, { Request, Response } from "express";
import cors from "cors";
import OpenAI from "openai";
import { ethers } from "ethers";
import { createZGComputeNetworkBroker } from "@0glabs/0g-serving-broker";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// ─── Config ───────────────────────────────────────────────────────────────────

const PORT = process.env.PORT ?? 3001;
const PROVIDER_ADDRESS = process.env.PROVIDER_ADDRESS!;
const MCP_SERVER_URL = process.env.MCP_SERVER_URL ?? "http://localhost:3000/mcp";
const USE_MOCK_MCP = MCP_SERVER_URL.includes("localhost");

if (!process.env.PRIVATE_KEY) { console.error("PRIVATE_KEY required"); process.exit(1); }
if (!PROVIDER_ADDRESS)        { console.error("PROVIDER_ADDRESS required"); process.exit(1); }

const SYSTEM_PROMPT = `You are a DeFi market analyst running on the 0G network.
You reason step-by-step and call tools by outputting a JSON block.

Available tools:
- get_eth_macro_price(chain: "ethereum"|"base")
- get_pool_volume(poolAddress: string, chain: "ethereum"|"base")
- get_whale_movements(poolAddress: string, chain: "ethereum"|"base", minAmountUSD: string)

When you need to call a tool, respond with ONLY this JSON (no other text):
{"action":"tool","name":"<tool_name>","args":{...}}

When you have enough data to answer, respond with ONLY this JSON:
{"action":"answer","sentiment":"BULLISH"|"BEARISH"|"NEUTRAL","reasoning":"<concise explanation>"}

Do not mix text and JSON. Respond with one JSON object per turn.`;

// ─── Types ────────────────────────────────────────────────────────────────────

interface ZGBroker {
  ledger: { getLedger: () => Promise<unknown>; depositFund: (n: number) => Promise<void> };
  inference: {
    acknowledgeProviderSigner: (a: string) => Promise<void>;
    getServiceMetadata: (a: string) => Promise<{ endpoint: string; model: string }>;
    getRequestHeaders: (a: string, c: string) => Promise<Record<string, string>>;
  };
}

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type Parsed = { action: string; name?: string; args?: Record<string, unknown>; sentiment?: string; reasoning?: string };

// ─── Singletons (init once at startup) ───────────────────────────────────────

let broker: ZGBroker;
let openai: OpenAI;
let llmModel: string;
let mcpClient: Client | null = null;

async function init() {
  // 0G broker
  const rpcProvider = new ethers.JsonRpcProvider("https://evmrpc-testnet.0g.ai");
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY!, rpcProvider);
  broker = await createZGComputeNetworkBroker(wallet) as unknown as ZGBroker;

  try {
    await broker.ledger.getLedger();
    console.log("[0G] Ledger exists");
  } catch {
    console.log("[0G] Creating ledger (3 A0GI)...");
    await broker.ledger.depositFund(3);
  }

  await broker.inference.acknowledgeProviderSigner(PROVIDER_ADDRESS);
  const { endpoint, model } = await broker.inference.getServiceMetadata(PROVIDER_ADDRESS);
  llmModel = model;
  openai = new OpenAI({ baseURL: endpoint, apiKey: "" });
  console.log(`[0G] Ready — model: ${model}`);

  // MCP
  if (!USE_MOCK_MCP) {
    try {
      mcpClient = new Client({ name: "0g-agent", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(MCP_SERVER_URL));
      await mcpClient.connect(transport);
      console.log(`[MCP] Connected to ${MCP_SERVER_URL}`);
    } catch (err) {
      console.warn(`[MCP] Failed, using mocks: ${err}`);
      mcpClient = null;
    }
  } else {
    console.log("[MCP] Using mock responses");
  }
}

// ─── Tool execution ───────────────────────────────────────────────────────────

function mockCallTool(name: string, args: Record<string, unknown>): unknown {
  const responses: Record<string, unknown> = {
    get_eth_macro_price: { status: "ok", ethPriceUSD: "3450.12" },
    get_pool_volume: { status: "ok", pool: { volumeUSD: "1200000000", totalValueLockedUSD: "98000000", token0: { symbol: "USDC" }, token1: { symbol: "WETH" }, feeTier: "500" } },
    get_whale_movements: { status: "ok", swaps: [{ timestamp: "1711929600", amountUSD: "520000", sender: "0xabc..." }, { timestamp: "1711926000", amountUSD: "310000", sender: "0xdef..." }] },
  };
  return responses[name] ?? { status: "error", message: `Unknown tool: ${name}` };
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (mcpClient) {
    const result = await mcpClient.callTool({ name, arguments: args });
    return result.content;
  }
  return mockCallTool(name, args);
}

// ─── JSON extractor ───────────────────────────────────────────────────────────

function extractJsonObjects(raw: string): Parsed[] {
  const results: Parsed[] = [];
  let depth = 0, start = -1;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "{") { if (depth === 0) start = i; depth++; }
    else if (raw[i] === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        try { results.push(JSON.parse(raw.slice(start, i + 1))); } catch { /* skip */ }
        start = -1;
      }
    }
  }
  return results;
}

// ─── SSE helper ───────────────────────────────────────────────────────────────

function sse(res: Response, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ─── Express app ─────────────────────────────────────────────────────────────

const app = express();
app.use(cors());
app.use(express.json());

// POST /api/chat — SSE stream of agent events
// Body: { message: string, history: Msg[] }
app.post("/api/chat", async (req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const { message, history = [] } = req.body as { message: string; history: Msg[] };

  const messages: Msg[] = [
    { role: "system", content: SYSTEM_PROMPT },
    ...history,
    { role: "user", content: message },
  ];

  const MAX_TOOL_ROUNDS = 10;

  try {
    for (let i = 0; i < MAX_TOOL_ROUNDS; i++) {
      const headers = await broker.inference.getRequestHeaders(PROVIDER_ADDRESS, JSON.stringify(messages));
      const response = await openai.chat.completions.create({ messages, model: llmModel }, { headers });
      const raw = response.choices[0].message.content ?? "";

      const jsonObjects = extractJsonObjects(raw);

      if (jsonObjects.length === 0) {
        sse(res, "answer", { sentiment: null, reasoning: raw });
        messages.push({ role: "assistant", content: raw });
        break;
      }

      const answerObj = jsonObjects.find((p) => p.action === "answer");
      if (answerObj) {
        sse(res, "answer", { sentiment: answerObj.sentiment, reasoning: answerObj.reasoning });
        messages.push({ role: "assistant", content: raw });
        break;
      }

      // Tool calls
      messages.push({ role: "assistant", content: raw });
      const toolResults: string[] = [];
      for (const parsed of jsonObjects) {
        if (parsed.action === "tool" && parsed.name && parsed.args) {
          sse(res, "tool_call", { name: parsed.name, args: parsed.args });
          const result = await callTool(parsed.name, parsed.args);
          sse(res, "tool_result", { name: parsed.name, result });
          toolResults.push(`${parsed.name}: ${JSON.stringify(result)}`);
        }
      }
      if (toolResults.length > 0) {
        messages.push({ role: "user", content: `Tool results:\n${toolResults.join("\n")}` });
      } else {
        sse(res, "answer", { sentiment: null, reasoning: raw });
        break;
      }
    }
  } catch (err) {
    sse(res, "error", { message: String(err) });
  }

  sse(res, "done", {});
  res.end();
});

app.get("/health", (_req, res) => res.json({ ok: true }));

init()
  .then(() => app.listen(PORT, () => console.log(`\n[Server] http://localhost:${PORT}\n`)))
  .catch((err) => { console.error("Init failed:", err); process.exit(1); });
