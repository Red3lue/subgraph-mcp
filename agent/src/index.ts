import "dotenv/config";
import * as readline from "readline";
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

// ─── Process a single user turn (may loop internally for tool calls) ─────────

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type Parsed = { action: string; name?: string; args?: Record<string, unknown>; sentiment?: string; reasoning?: string };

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

async function processUserTurn(
  messages: Msg[],
  broker: ZGBroker,
  openai: OpenAI,
  model: string,
  mcpClient: Client | null,
): Promise<void> {
  const MAX_TOOL_ROUNDS = 10;

  for (let i = 0; i < MAX_TOOL_ROUNDS; i++) {
    const headers = await broker.inference.getRequestHeaders(PROVIDER_ADDRESS, JSON.stringify(messages));
    const response = await openai.chat.completions.create({ messages, model }, { headers });

    const raw = response.choices[0].message.content ?? "";
    const jsonObjects = extractJsonObjects(raw);

    // No JSON found — plain text response
    if (jsonObjects.length === 0) {
      console.log(`\n${raw}\n`);
      messages.push({ role: "assistant", content: raw });
      return;
    }

    // Final answer
    const answerObj = jsonObjects.find((p) => p.action === "answer");
    if (answerObj) {
      const output = `Sentiment: ${answerObj.sentiment}\n${answerObj.reasoning}`;
      console.log(`\n${output}\n`);
      messages.push({ role: "assistant", content: raw });
      return;
    }

    // Tool calls — execute all, feed results back
    messages.push({ role: "assistant", content: raw });
    const toolResults: string[] = [];
    for (const parsed of jsonObjects) {
      if (parsed.action === "tool" && parsed.name && parsed.args) {
        const result = await callTool(mcpClient, parsed.name, parsed.args);
        console.log(`  [tool] ${parsed.name} → ${JSON.stringify(result)}`);
        toolResults.push(`${parsed.name}: ${JSON.stringify(result)}`);
      }
    }
    if (toolResults.length > 0) {
      messages.push({ role: "user", content: `Tool results:\n${toolResults.join("\n")}` });
    } else {
      console.log(`\n${raw}\n`);
      return;
    }
  }
}

// ─── Interactive chat loop ───────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("\n=== 0G DeFi Agent ===\n");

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
  console.log("[0G] Ready\n");

  const messages: Msg[] = [{ role: "system", content: SYSTEM_PROMPT }];

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (prompt: string): Promise<string> =>
    new Promise((resolve) => rl.question(prompt, resolve));

  console.log("Type your question (or \"exit\" to quit):\n");

  while (true) {
    const input = await ask("you > ");
    const trimmed = input.trim();
    if (!trimmed) continue;
    if (trimmed.toLowerCase() === "exit" || trimmed.toLowerCase() === "quit") {
      console.log("Goodbye.");
      break;
    }

    messages.push({ role: "user", content: trimmed });
    process.stdout.write("\nagent > ");
    await processUserTurn(messages, broker, openai, model, mcpClient);
  }

  if (mcpClient) await mcpClient.close();
  rl.close();
  process.exit(0);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
