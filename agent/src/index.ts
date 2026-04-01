import "dotenv/config";
import OpenAI from "openai";
import { ethers } from "ethers";
import { createZGComputeNetworkBroker } from "@0glabs/0g-serving-broker";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// ─── Config ──────────────────────────────────────────────────────────────────

const USE_MOCK_MCP = !process.env.MCP_SERVER_URL || process.env.MCP_SERVER_URL.includes("localhost");
const MCP_SERVER_URL = process.env.MCP_SERVER_URL ?? "http://localhost:3000/mcp";
const PROVIDER_ADDRESS = process.env.PROVIDER_ADDRESS!;

if (!process.env.PRIVATE_KEY) { console.error("PRIVATE_KEY required in .env"); process.exit(1); }
if (!PROVIDER_ADDRESS)        { console.error("PROVIDER_ADDRESS required in .env"); process.exit(1); }

// ─── System prompt — ReAct style (no native function calling needed) ──────────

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

// ─── Mock MCP responses ───────────────────────────────────────────────────────

function mockCallTool(name: string, args: Record<string, unknown>): unknown {
  console.log(`  [MOCK MCP] ${name}(${JSON.stringify(args)})`);
  const responses: Record<string, unknown> = {
    get_eth_macro_price: { status: "ok", ethPriceUSD: "3450.12" },
    get_pool_volume: {
      status: "ok",
      pool: {
        volumeUSD: "1200000000",
        totalValueLockedUSD: "98000000",
        token0: { symbol: "USDC" },
        token1: { symbol: "WETH" },
        feeTier: "500",
      },
    },
    get_whale_movements: {
      status: "ok",
      swaps: [
        { timestamp: "1711929600", amountUSD: "520000", amount0: "-520000", amount1: "150.72", sender: "0xabc123..." },
        { timestamp: "1711926000", amountUSD: "310000", amount0: "310000",  amount1: "-89.85", sender: "0xdef456..." },
      ],
    },
  };
  return responses[name] ?? { status: "error", message: `Unknown tool: ${name}` };
}

// ─── Real MCP client ──────────────────────────────────────────────────────────

async function connectMCP(): Promise<Client> {
  const client = new Client({ name: "0g-agent", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_SERVER_URL));
  await client.connect(transport);
  console.log(`[MCP] Connected to ${MCP_SERVER_URL}`);
  return client;
}

async function callTool(
  mcpClient: Client | null,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (mcpClient) {
    const result = await mcpClient.callTool({ name, arguments: args });
    return result.content;
  }
  return mockCallTool(name, args);
}

// ─── 0G Compute ───────────────────────────────────────────────────────────────

interface ZGBroker {
  ledger: {
    getLedger: () => Promise<unknown>;
    depositFund: (amount: number) => Promise<void>;
  };
  inference: {
    acknowledgeProviderSigner: (addr: string) => Promise<void>;
    getServiceMetadata: (addr: string) => Promise<{ endpoint: string; model: string }>;
    getRequestHeaders: (addr: string, content: string) => Promise<Record<string, string>>;
  };
}

async function initBroker(): Promise<{ broker: ZGBroker; openai: OpenAI; model: string }> {
  const rpcProvider = new ethers.JsonRpcProvider("https://evmrpc-testnet.0g.ai");
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY!, rpcProvider);
  const broker = await createZGComputeNetworkBroker(wallet) as unknown as ZGBroker;

  // Only deposit if ledger doesn't exist yet
  try {
    await broker.ledger.getLedger();
    console.log("[0G] Ledger account exists");
  } catch {
    console.log("[0G] Creating ledger account (one-time, 3 A0GI)...");
    await broker.ledger.depositFund(3);
    console.log("[0G] Ledger created");
  }

  await broker.inference.acknowledgeProviderSigner(PROVIDER_ADDRESS);
  const { endpoint, model } = await broker.inference.getServiceMetadata(PROVIDER_ADDRESS);
  console.log(`[0G] endpoint: ${endpoint}  model: ${model}`);

  const openai = new OpenAI({ baseURL: endpoint, apiKey: "" });
  return { broker, openai, model };
}

// ─── Agent loop (ReAct — no native function calling) ─────────────────────────

async function runAgent(userQuery: string): Promise<void> {
  console.log("\n=== 0G DeFi Agent ===");
  console.log(`Query: ${userQuery}\n`);

  // MCP setup
  let mcpClient: Client | null = null;
  if (!USE_MOCK_MCP) {
    try {
      mcpClient = await connectMCP();
    } catch (err) {
      console.warn(`[MCP] Connection failed, using mocks: ${err}`);
    }
  } else {
    console.log("[MCP] Using mock responses");
  }

  // 0G Compute setup
  const { broker, openai, model } = await initBroker();
  console.log("[0G] Compute broker ready\n");

  type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;
  const messages: Msg[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: userQuery },
  ];

  const MAX_ITERATIONS = 10;

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const headers = await broker.inference.getRequestHeaders(PROVIDER_ADDRESS, JSON.stringify(messages));

    const response = await openai.chat.completions.create(
      { messages, model },
      { headers },
    );

    const raw = response.choices[0].message.content ?? "";
    console.log(`[LLM turn ${i + 1}] ${raw}`);

    // Extract all JSON objects from the response (model may batch multiple tool calls)
    type Parsed = { action: string; name?: string; args?: Record<string, unknown>; sentiment?: string; reasoning?: string };
    const jsonObjects: Parsed[] = [];
    const jsonRegex = /\{[^{}]*\}/g;
    // Use a depth-aware extractor to handle nested objects
    let depth = 0, start = -1;
    for (let ci = 0; ci < raw.length; ci++) {
      if (raw[ci] === "{") { if (depth === 0) start = ci; depth++; }
      else if (raw[ci] === "}") {
        depth--;
        if (depth === 0 && start !== -1) {
          try { jsonObjects.push(JSON.parse(raw.slice(start, ci + 1))); } catch { /* skip malformed */ }
          start = -1;
        }
      }
    }
    void jsonRegex; // suppress unused warning

    if (jsonObjects.length === 0) {
      console.log("\n=== Agent Analysis ===");
      console.log(raw);
      console.log("=====================\n");
      break;
    }

    // Check if any object is a final answer
    const answerObj = jsonObjects.find((p) => p.action === "answer");
    if (answerObj) {
      console.log("\n=== Agent Analysis ===");
      console.log(`Sentiment : ${answerObj.sentiment}`);
      console.log(`Reasoning : ${answerObj.reasoning}`);
      console.log("=====================\n");
      break;
    }

    // Execute all tool calls, collect results
    messages.push({ role: "assistant", content: raw });
    const toolResults: string[] = [];
    for (const parsed of jsonObjects) {
      if (parsed.action === "tool" && parsed.name && parsed.args) {
        const result = await callTool(mcpClient, parsed.name, parsed.args);
        console.log(`  [Tool result] ${parsed.name} → ${JSON.stringify(result)}`);
        toolResults.push(`${parsed.name}: ${JSON.stringify(result)}`);
      }
    }
    if (toolResults.length > 0) {
      messages.push({ role: "user", content: `Tool results:\n${toolResults.join("\n")}` });
    } else {
      console.error("No recognizable actions in:", raw);
      break;
    }
  }

  if (mcpClient) await mcpClient.close();
}

// ─── Entrypoint ───────────────────────────────────────────────────────────────

const query = process.argv[2] ??
  "Analyze USDC/WETH on Ethereum (pool 0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640). " +
  "Get the ETH price, pool volume, and any whale movements above $50,000. " +
  "Give me a market sentiment.";

runAgent(query).catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
