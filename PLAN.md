# Execution Plan: 0G-DeFi-MCP (2h 30m)

## Pre-Flight Checklist (First 10 minutes)

Before writing any code, everyone must do this:

1. **Get a Graph API key** from [The Graph Studio](https://thegraph.com/studio/) and test it works:
   ```bash
   curl -X POST \
     'https://gateway.thegraph.com/api/YOUR_KEY/subgraphs/id/5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV' \
     -H 'Content-Type: application/json' \
     -d '{"query":"{ bundles(first:1) { ethPriceUSD } }"}'
   ```
   If this returns data, the key works. If it 429s, we have a rate limit problem — address immediately.

2. **Create `.gitignore`** — exclude `node_modules/`, `.env`, `dist/`

3. **Lock in demo pool addresses** (verified, 0.05% fee tier, highest liquidity):
   - **USDC/WETH Ethereum**: `0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640` (lowercase!)
   - **USDC/WETH Base**: `0xd0b53d9277642d899df5c87a3966a349a798f224` (lowercase!)
   - **Important:** The Graph indexes addresses in lowercase. Always `.toLowerCase()` before querying.

4. **Verify 0G Compute access** — do you have a provider address? Run `broker.inference.listService()` to see available services. If this fails, the agent demo is blocked.

5. **0G testnet wallet** — need A0GI tokens for storage gas and compute ledger. Hit the faucet now.

---

## Project Structure

This is **two separate projects** on two machines:

```
subgraph-mcp/
├── mcp-server/          # Deployed on external server
│   ├── src/
│   │   └── index.ts     # MCP server + 3 tools
│   ├── .env             # GRAPH_API_KEY
│   ├── package.json
│   └── tsconfig.json
│
├── agent/               # Runs locally or on 0G infra
│   ├── src/
│   │   ├── index.ts     # Agent loop (main)
│   │   └── storage.ts   # 0G Storage upload (Phase 3)
│   ├── .env             # PRIVATE_KEY, PROVIDER_ADDRESS
│   ├── package.json
│   └── tsconfig.json
│
└── PLAN.md
```

Person A works in `mcp-server/`. Person B works in `agent/`. They share nothing except the MCP endpoint URL.

---

## 2-Person Task Split

### Timeline Overview
```
Time    Person A (MCP Server + Storage)         Person B (Agent + 0G Compute)
─────   ──────────────────────────────────      ──────────────────────────────────
0:00    Pre-flight: test Graph API key,         Pre-flight: hit 0G faucet, verify
        create .gitignore                       provider with listService()
0:05    Scaffold mcp-server/: npm init,         Scaffold agent/: npm init,
        deps, tsconfig.json                     deps, tsconfig.json
0:15    Build 3 tools + Streamable HTTP         Get 0G Compute working: broker init,
        server (the bulk of Phase 1)            depositFund, one successful chat
0:30    (continued)                             Build agent loop with MOCK MCP
                                                responses (don't wait for Person A)
0:50    Test all 3 tools locally, fix bugs      (continued)
1:00    Deploy to external server               ┐
        ─────────────── SYNC POINT ─────────────┘
1:00    ┌─ 5-min standup: swap mocks ──────────┐
1:05    └─ for real MCP connection ─────────────┘
1:05    Help Person B debug integration         Connect to real MCP server,
                                                debug end-to-end
1:15    Start storage.ts (Phase 3)              Full loop working: agent calls
                                                tools via MCP, reasons over data
1:30    (continued — or help B if stuck)        Wire in storage.ts if ready
1:45    Storage done (or cut it)                Test full flow with storage
2:00    ─────────────── DEMO PREP ──────────────────────────────────────────
2:00    Help with demo script                   Script demo conversation, rehearse
2:15    Prepare architecture slide              Rehearse end-to-end demo
2:30    DONE                                    DONE
```

### Decision Rules
- **1:00 mark:** If MCP server isn't deployed yet, Person B keeps using mocks. Person A focuses solely on getting it live.
- **1:30 mark:** If storage isn't working, CUT IT. The agent + MCP demo is strong enough.
- **2:00 mark:** Stop all coding. Only demo polish from here.

### Who Owns What
| Component | Owner | Fallback if blocked |
|---|---|---|
| MCP Server (3 tools) | Person A | N/A — this is the critical path |
| MCP deployment | Person A | Run locally on Person B's machine via stdio if deploy fails |
| Agent loop | Person B | Use direct OpenAI/Anthropic key if 0G Compute is down |
| 0G Compute integration | Person B | Fall back to any OpenAI-compatible endpoint |
| 0G Storage (Phase 3) | Person A builds, Person B wires in | Skip entirely |
| Demo script | Person B | Pre-record a video if live demo is flaky |

---

## Architecture

```
  EXTERNAL SERVER                         AGENT MACHINE
┌──────────────────────┐     HTTP      ┌───────────────────────────┐
│  MCP Server          │<──────────────│  Agent Loop (our code)    │
│  StreamableHTTP      │               │  ┌───────────────────┐    │
│  3 tools             │               │  │ MCP Client (SDK)  │────┘
│  └─> The Graph APIs  │               │  └───────────────────┘
└──────────────────────┘               │  ┌───────────────────┐    ┌──────────────┐
                                       │  │ LLM Client (OpenAI│───>│ 0G Compute   │
                                       │  │ SDK, empty apiKey)│    │ (inference)  │
                                       │  └───────────────────┘    └──────────────┘
                                       │  ┌───────────────────┐    ┌──────────────┐
                                       │  │ Storage Client    │───>│ 0G Storage   │
                                       │  │ (0g-ts-sdk)       │    │ (immutable)  │
                                       │  └───────────────────┘    └──────────────┘
                                       └───────────────────────────┘
```

The agent loop:
1. Sends prompts to 0G Compute (OpenAI-compatible)
2. Parses tool calls from the response
3. Executes them via MCP client -> MCP server -> The Graph
4. Feeds results back to the LLM
5. Logs the final reasoning to 0G Storage

---

## Phase 1 — MCP Server (0:00 – 1:00) <- CRITICAL PATH

### Setup
```bash
mkdir mcp-server && cd mcp-server
npm init -y
npm install @modelcontextprotocol/sdk@1.29 express cors dotenv
npm install -D typescript @types/express @types/cors @types/node ts-node
```

### tsconfig.json
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "Node16",
    "moduleResolution": "Node16",
    "outDir": "dist",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true
  },
  "include": ["src"]
}
```

### Transport: Stateful Streamable HTTP

SSE is deprecated in MCP SDK v1.29. Use `StreamableHTTPServerTransport` with **session management** — each client session gets its own transport + server pair:

```typescript
import express, { Request, Response } from "express";
import cors from "cors";
import { randomUUID } from "crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

const app = express();
app.use(express.json());
app.use(cors());

// Session map: sessionId -> transport
const transports: Record<string, StreamableHTTPServerTransport> = {};

// Factory: creates a NEW McpServer per session (tools are identical)
function createServer(): McpServer {
  const server = new McpServer({ name: "0g-defi-mcp", version: "1.0.0" });

  // Register tools here (see "Tools" section below)

  return server;
}

// POST /mcp — handles all JSON-RPC messages
app.post("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (sessionId && transports[sessionId]) {
    // Existing session — reuse transport
    await transports[sessionId].handleRequest(req, res, req.body);
    return;
  }

  if (!sessionId && isInitializeRequest(req.body)) {
    // New session — create transport + server
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        transports[sid] = transport;
      },
    });

    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) delete transports[sid];
    };

    const server = createServer();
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

// GET /mcp — SSE stream for server-to-client notifications
app.get("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send("Invalid or missing session ID");
    return;
  }
  await transports[sessionId].handleRequest(req, res);
});

// DELETE /mcp — session termination
app.delete("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send("Invalid or missing session ID");
    return;
  }
  await transports[sessionId].handleRequest(req, res);
});

app.listen(3000, () => console.log("MCP server on http://0.0.0.0:3000/mcp"));

process.on("SIGINT", async () => {
  for (const t of Object.values(transports)) await t.close();
  process.exit(0);
});
```

### Tools (3 total — no more)

All pool addresses must be **lowercased** before querying — The Graph indexes in lowercase.

**`get_pool_volume(poolAddress, chain)`**
- Maps `chain` to subgraph URL
- GraphQL: `{ pool(id: "${poolAddress.toLowerCase()}") { volumeUSD totalValueLockedUSD token0 { symbol } token1 { symbol } feeTier } }`
- Returns: `{ status: "ok", pool: {...} }` or `{ status: "error", message: "..." }`

**`get_whale_movements(poolAddress, chain, minAmountUSD)`**
- GraphQL: `{ swaps(where: { pool: "${poolAddress.toLowerCase()}", amountUSD_gt: "${minAmountUSD}" }, orderBy: timestamp, orderDirection: desc, first: 10) { timestamp amountUSD amount0 amount1 sender } }`
- Returns: `{ status: "ok", swaps: [...] }` or `{ status: "error", message: "..." }`

**`get_eth_macro_price(chain)`**
- GraphQL: `{ bundles(first: 1) { ethPriceUSD } }`
- Returns: `{ status: "ok", ethPriceUSD: "..." }` or `{ status: "error", message: "..." }`

### Error handling
Every tool returns `{ status: "error", message: "..." }` on failure so the agent knows the fetch failed instead of hallucinating from empty data.

### Subgraph URL mapping
```typescript
const SUBGRAPH_URLS: Record<string, string> = {
  ethereum: `https://gateway.thegraph.com/api/${API_KEY}/subgraphs/id/5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV`,
  base: `https://gateway.thegraph.com/api/${API_KEY}/subgraphs/id/FUbEPQw1oMghy39fwWBFY5fE6MXPXZQtjncQy2cXdrNS`,
};
```

### Testing
Test with MCP Inspector CLI or curl against `http://localhost:3000/mcp`.

---

## Phase 2 — Agent Loop + 0G Compute (0:45 – 1:45, overlaps Phase 1)

### Setup
```bash
mkdir agent && cd agent
npm init -y
npm install openai @0glabs/0g-serving-broker @modelcontextprotocol/sdk@1.29 ethers dotenv
npm install -D typescript @types/node ts-node
```

Same `tsconfig.json` as Phase 1.

### 0G Broker API (VERIFIED — these are the real method names)

```typescript
import { ethers } from "ethers";
import { createZGComputeNetworkBroker } from "@0glabs/0g-serving-broker";
import OpenAI from "openai";

// 1. Init broker
const provider = new ethers.JsonRpcProvider("https://evmrpc-testnet.0g.ai");
const wallet = new ethers.Wallet(process.env.PRIVATE_KEY!, provider);
const broker = await createZGComputeNetworkBroker(wallet);

// 2. Fund ledger (one-time)
await broker.ledger.depositFund(10);

// 3. Get provider endpoint
const PROVIDER_ADDRESS = process.env.PROVIDER_ADDRESS!;
await broker.inference.acknowledgeProviderSigner(PROVIDER_ADDRESS); // one-time
const { endpoint, model } = await broker.inference.getServiceMetadata(PROVIDER_ADDRESS);

// 4. Create OpenAI client pointing at 0G
const openai = new OpenAI({
  baseURL: endpoint,  // already includes path — do NOT append /v1/proxy
  apiKey: "",          // empty — auth is via per-request headers
});

// 5. Make a request with per-request auth headers
const content = "Analyze the market";
const headers = await broker.inference.getRequestHeaders(PROVIDER_ADDRESS, content);
const completion = await openai.chat.completions.create(
  { messages: [{ role: "user", content }], model },
  { headers: { ...headers } },
);
```

**Key corrections from previous plan version:**
| What | Old (WRONG) | Correct |
|------|-------------|---------|
| Factory | `createZGServingNetworkBroker` | `createZGComputeNetworkBroker` |
| Metadata | `broker.getServiceMetadata(addr, name)` | `broker.inference.getServiceMetadata(addr)` |
| Auth | `apiKey: headers["Authorization"]` | `apiKey: ""` + pass headers per-request |
| Base URL | `${endpoint}/v1/proxy` | Just `endpoint` (path included) |

### MCP Client connection
```typescript
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const mcpClient = new Client({ name: "0g-agent", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(
  new URL("http://YOUR_MCP_SERVER:3000/mcp")
);
await mcpClient.connect(transport);
```

### Agent loop
```typescript
const tools = await mcpClient.listTools(); // discover MCP tools
// Convert MCP tool schemas to OpenAI function format
const openaiTools = tools.tools.map(t => ({
  type: "function" as const,
  function: { name: t.name, description: t.description, parameters: t.inputSchema },
}));

let messages = [
  { role: "system", content: SYSTEM_PROMPT },
  { role: "user", content: userQuery },
];

while (true) {
  const headers = await broker.inference.getRequestHeaders(PROVIDER_ADDRESS, JSON.stringify(messages));
  const response = await openai.chat.completions.create(
    { messages, model, tools: openaiTools },
    { headers: { ...headers } },
  );

  const choice = response.choices[0];
  if (choice.finish_reason === "tool_calls" && choice.message.tool_calls) {
    messages.push(choice.message);
    for (const tc of choice.message.tool_calls) {
      const result = await mcpClient.callTool({
        name: tc.function.name,
        arguments: JSON.parse(tc.function.arguments),
      });
      messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result.content) });
    }
  } else {
    console.log("Agent decision:", choice.message.content);
    break;
  }
}
```

### System prompt
```
You are a DeFi market analyst running on the 0G network. You have access to
three MCP tools that query live Uniswap V3 data from The Graph:

- get_eth_macro_price: Get current ETH price on a given chain
- get_pool_volume: Get volume and TVL for a specific pool
- get_whale_movements: Detect large swaps in a pool above a USD threshold

Use these tools as needed to answer the user's question. When providing market
analysis, synthesize your findings into a sentiment score (BULLISH / BEARISH /
NEUTRAL) with clear reasoning. Be concise.
```

### Parallel work (while waiting for MCP server)
Person B should build the agent loop with **hardcoded mock tool responses** so integration is instant once the real MCP server is ready. Mock example:
```typescript
// Temporary mock — remove when MCP server is live
const MOCK_RESPONSES = {
  get_eth_macro_price: { status: "ok", ethPriceUSD: "3450.12" },
  get_pool_volume: { status: "ok", pool: { volumeUSD: "1200000000", totalValueLockedUSD: "98000000" } },
  get_whale_movements: { status: "ok", swaps: [{ timestamp: "1711929600", amountUSD: "520000", sender: "0xabc..." }] },
};
```

---

## Phase 3 — 0G Storage / Proof of Reasoning (1:30 – 2:00)

Skip if behind schedule — the agent analysis alone is a strong demo.

### Dependencies (in the `agent/` project)
```bash
npm install @0gfoundation/0g-ts-sdk
# ethers already installed from Phase 2
```

### Concrete implementation (`agent/src/storage.ts`)
```typescript
import { Indexer, MemData } from "@0gfoundation/0g-ts-sdk";
import { ethers } from "ethers";

const evmRpc  = "https://evmrpc-testnet.0g.ai";
const indRpc  = "https://indexer-storage-testnet-turbo.0g.ai";
const signer  = new ethers.Wallet(process.env.PRIVATE_KEY!, new ethers.JsonRpcProvider(evmRpc));
const indexer = new Indexer(indRpc);

export async function logReasoning(data: object): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const memFile = new MemData(bytes);
  const [tx, err] = await indexer.upload(memFile, evmRpc, signer);
  if (err) throw err;
  return tx.rootHash; // content-addressable ID — use to retrieve later
}
```

### What to store
```json
{
  "timestamp": "2026-04-01T...",
  "prompt": "Analyze USDC/WETH on Ethereum...",
  "subgraph_data": { "ethPrice": "...", "pool": {}, "swaps": [] },
  "decision": "BULLISH",
  "reasoning": "ETH price rising, TVL increasing, whale accumulation detected...",
  "rootHash": "0x..."
}
```

### Requirements
- A 0G testnet wallet with A0GI tokens for gas
- Get testnet tokens from the 0G faucet EARLY — faucets can be slow

---

## Phase 4 — Demo Polish (2:00 – 2:30)

1. Script a demo conversation using these known inputs:
   - `get_eth_macro_price("ethereum")` — baseline
   - `get_pool_volume("0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640", "ethereum")` — ETH mainnet USDC/WETH
   - `get_whale_movements("0xd0b53d9277642d899df5c87a3966a349a798f224", "base", "50000")` — Base whale detection
2. Show the full loop: agent reasons -> calls tools -> gets data -> produces analysis -> stores proof
3. Prepare 1-slide architecture diagram (Brain -> Senses -> Ledger)
4. **Fallback**: if 0G Storage isn't ready, the agent + MCP demo is still complete

---

## Key Decisions

| Decision | Recommendation |
|---|---|
| Language | TypeScript (best MCP SDK support) |
| MCP Transport | **Streamable HTTP** with stateful sessions (SSE is deprecated in SDK v1.29) |
| Agent framework | Custom loop: OpenAI SDK -> 0G Compute + MCP SDK client |
| HTTP queries | Native `fetch()` — no `graphql-request` needed |
| Storage SDK | `@0gfoundation/0g-ts-sdk` with `MemData` for in-memory upload |
| Project structure | Two separate projects: `mcp-server/` and `agent/` |
| CORS | Enabled on MCP server (`cors` middleware) |
| Who does what | **2 people:** Person A: MCP server + storage. Person B: Agent loop + 0G Compute + demo. See "2-Person Task Split" above. |

---

## Biggest Risks

1. **0G Compute access** — do you have a provider address? Run `broker.inference.listService()` in the first 15 minutes. If no providers are available, fall back to a direct OpenAI/Anthropic key for the demo.
2. **The Graph rate limits** — free tier may throttle. Test the curl command immediately.
3. **MCP <-> Agent handshake** — get ONE tool call working end-to-end ASAP, even with hardcoded data.
4. **0G testnet faucet** — can be slow. Request tokens immediately.
5. **Scope creep** — 3 tools is enough. Do NOT add more during the hackathon.

---

## Subgraph References

- **Uniswap V3 Ethereum**: `5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV`
- **Uniswap V3 Base**: `FUbEPQw1oMghy39fwWBFY5fE6MXPXZQtjncQy2cXdrNS`
- **Query URL pattern**: `https://gateway.thegraph.com/api/[API_KEY]/subgraphs/id/[SUBGRAPH_ID]`

## Demo Pool Addresses (LOWERCASE — required for The Graph)

- **USDC/WETH Ethereum (0.05% fee)**: `0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640`
- **USDC/WETH Base (0.05% fee)**: `0xd0b53d9277642d899df5c87a3966a349a798f224`
