// Crash early: if GRAPH_API_KEY is absent every tool call would silently 401
// at The Graph. Surface the misconfiguration at startup instead.
function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required environment variable: ${key}`);
  return value;
}

const GRAPH_API_KEY = requireEnv("GRAPH_API_KEY");

const ETHEREUM_SUBGRAPH_ID = "5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV";
const BASE_SUBGRAPH_ID = "FUbEPQw1oMghy39fwWBFY5fE6MXPXZQtjncQy2cXdrNS";

const SUBGRAPH_BASE_URL = "https://gateway.thegraph.com/api";

export const CHAIN_SUBGRAPH_URLS = {
  ethereum: `${SUBGRAPH_BASE_URL}/${GRAPH_API_KEY}/subgraphs/id/${ETHEREUM_SUBGRAPH_ID}`,
  base: `${SUBGRAPH_BASE_URL}/${GRAPH_API_KEY}/subgraphs/id/${BASE_SUBGRAPH_ID}`,
} as const;

export type Chain = keyof typeof CHAIN_SUBGRAPH_URLS;
