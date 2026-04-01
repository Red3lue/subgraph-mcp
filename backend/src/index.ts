import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import OpenAI from "openai";
import { ethers } from "ethers";
import { createZGComputeNetworkBroker } from "@0glabs/0g-serving-broker";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// ─── Secrets (set via: firebase functions:secrets:set PRIVATE_KEY) ────────────
const PRIVATE_KEY_SECRET = defineSecret("PRIVATE_KEY");

// ─── Config ───────────────────────────────────────────────────────────────────
const PROVIDER_ADDRESS = "0xa48f01287233509FD694a22Bf840225062E67836";
const MCP_URL = "https://us-central1-subgraph-mcp.cloudfunctions.net/mcp";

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

// ─── Module-level cache (warm between invocations) ────────────────────────────
let cachedBroker: ZGBroker | null = null;
let cachedOpenAI: OpenAI | null = null;
let cachedModel: string | null = null;
let cachedMcp: Client | null = null;

async function getBroker(privateKey: string): Promise<{ broker: ZGBroker; openai: OpenAI; model: string }> {
  if (cachedBroker && cachedOpenAI && cachedModel) {
    return { broker: cachedBroker, openai: cachedOpenAI, model: cachedModel };
  }
  const rpc = new ethers.JsonRpcProvider("https://evmrpc-testnet.0g.ai");
  const wallet = new ethers.Wallet(privateKey, rpc);
  const broker = await createZGComputeNetworkBroker(wallet) as unknown as ZGBroker;

  try { await broker.ledger.getLedger(); }
  catch { await broker.ledger.depositFund(3); }

  await broker.inference.acknowledgeProviderSigner(PROVIDER_ADDRESS);
  const { endpoint, model } = await broker.inference.getServiceMetadata(PROVIDER_ADDRESS);
  const openai = new OpenAI({ baseURL: endpoint, apiKey: "" });

  cachedBroker = broker;
  cachedOpenAI = openai;
  cachedModel = model;
  return { broker, openai, model };
}

async function getMcp(): Promise<Client> {
  if (cachedMcp) return cachedMcp;
  const client = new Client({ name: "0g-agent", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL));
  await client.connect(transport);
  cachedMcp = client;
  return client;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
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

function sse(res: { write: (s: string) => void }, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ─── Cloud Function ───────────────────────────────────────────────────────────
export const chat = onRequest(
  { secrets: [PRIVATE_KEY_SECRET], cors: true, timeoutSeconds: 300, memory: "512MiB" },
  async (req, res) => {
    if (req.method === "OPTIONS") { res.status(204).send(""); return; }
    if (req.method !== "POST") { res.status(405).send("Method Not Allowed"); return; }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const { message, history = [] } = req.body as { message: string; history: Msg[] };

    try {
      const privateKey = PRIVATE_KEY_SECRET.value();
      const { broker, openai, model } = await getBroker(privateKey);
      const mcp = await getMcp();

      const messages: Msg[] = [
        { role: "system", content: SYSTEM_PROMPT },
        ...history,
        { role: "user", content: message },
      ];

      for (let i = 0; i < 10; i++) {
        const headers = await broker.inference.getRequestHeaders(PROVIDER_ADDRESS, JSON.stringify(messages));
        const response = await openai.chat.completions.create({ messages, model }, { headers });
        const raw = response.choices[0].message.content ?? "";
        const jsonObjects = extractJsonObjects(raw);

        if (jsonObjects.length === 0) {
          sse(res, "answer", { sentiment: null, reasoning: raw });
          break;
        }

        const answerObj = jsonObjects.find((p) => p.action === "answer");
        if (answerObj) {
          sse(res, "answer", { sentiment: answerObj.sentiment, reasoning: answerObj.reasoning });
          break;
        }

        messages.push({ role: "assistant", content: raw });
        const toolResults: string[] = [];
        for (const parsed of jsonObjects) {
          if (parsed.action === "tool" && parsed.name && parsed.args) {
            sse(res, "tool_call", { name: parsed.name, args: parsed.args });
            const result = await mcp.callTool({ name: parsed.name, arguments: parsed.args });
            sse(res, "tool_result", { name: parsed.name, result: result.content });
            toolResults.push(`${parsed.name}: ${JSON.stringify(result.content)}`);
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
  }
);
