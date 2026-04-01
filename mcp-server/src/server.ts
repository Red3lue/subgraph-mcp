import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CHAIN_SUBGRAPH_URLS, type Chain } from "./config.js";
import {
  fetchEthPrice,
  fetchPoolVolume,
  fetchWhaleMovements,
} from "./subgraph.js";

// Derive enum values from the config's single source of truth so adding a
// new chain to CHAIN_SUBGRAPH_URLS automatically makes it valid here.
const chainValues = Object.keys(CHAIN_SUBGRAPH_URLS) as [Chain, ...Chain[]];

const chainSchema = z
  .enum(chainValues)
  .describe(`Target chain: ${chainValues.join(" or ")}`);

// Validates and normalises pool addresses: must be a 40-hex-char Ethereum address.
// Normalised to lowercase because The Graph indexes IDs in lowercase.
// .describe() precedes .transform() so the description attaches to the input schema,
// not the transform output — ensuring MCP clients see the description in tool schemas.
const poolAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "Must be a valid Ethereum address (0x + 40 hex chars)")
  .describe("Pool contract address (0x…, 40 hex chars)")
  .transform((address) => address.toLowerCase());

// Validates that minAmountUSD is a positive decimal string before it is
// sent as a GraphQL BigDecimal variable.
const minAmountUSDSchema = z
  .string()
  .regex(/^\d+(\.\d+)?$/, "Must be a positive numeric string, e.g. '50000'")
  .describe("Minimum swap size in USD, e.g. '50000'");

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "0g-defi-mcp", version: "1.0.0" });

  server.registerTool(
    "get_eth_macro_price",
    {
      description: "Get the current ETH price in USD from a Uniswap V3 bundle on the given chain.",
      inputSchema: { chain: chainSchema },
    },
    getEthMacroPrice
  );

  server.registerTool(
    "get_pool_volume",
    {
      description: "Get 24h volume and TVL for a Uniswap V3 pool.",
      inputSchema: {
        poolAddress: poolAddressSchema,
        chain: chainSchema,
      },
    },
    getPoolVolume
  );

  server.registerTool(
    "get_whale_movements",
    {
      description: "Fetch the 10 most recent swaps in a Uniswap V3 pool that exceed a USD threshold.",
      inputSchema: {
        poolAddress: poolAddressSchema,
        chain: chainSchema,
        minAmountUSD: minAmountUSDSchema,
      },
    },
    getWhaleMovements
  );

  return server;
}

async function getEthMacroPrice({ chain }: { chain: Chain }) {
  try {
    const result = await fetchEthPrice(chain);
    const ethPriceUSD = result.bundles[0]?.ethPriceUSD ?? "0";
    return buildToolResult({ ethPriceUSD });
  } catch (err) {
    return buildErrorResult(toErrorMessage(err));
  }
}

async function getPoolVolume({
  poolAddress,
  chain,
}: {
  poolAddress: string;
  chain: Chain;
}) {
  try {
    const result = await fetchPoolVolume(chain, poolAddress);
    if (!result.pool) {
      return buildErrorResult(`Pool ${poolAddress} not found on ${chain}`);
    }
    return buildToolResult({ pool: result.pool });
  } catch (err) {
    return buildErrorResult(toErrorMessage(err));
  }
}

async function getWhaleMovements({
  poolAddress,
  chain,
  minAmountUSD,
}: {
  poolAddress: string;
  chain: Chain;
  minAmountUSD: string;
}) {
  try {
    const result = await fetchWhaleMovements(chain, poolAddress, minAmountUSD);
    return buildToolResult({ swaps: result.swaps });
  } catch (err) {
    return buildErrorResult(toErrorMessage(err));
  }
}

function buildToolResult(payload: Record<string, unknown>) {
  return buildContent({ status: "ok", ...payload });
}

function buildErrorResult(message: string) {
  return buildContent({ status: "error", message });
}

function buildContent(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
