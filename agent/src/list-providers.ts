import "dotenv/config";
import { ethers } from "ethers";
import { createZGComputeNetworkBroker } from "@0glabs/0g-serving-broker";

async function main() {
  const rpc = "https://evmrpc-testnet.0g.ai";
  const provider = new ethers.JsonRpcProvider(rpc);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY!, provider);

  const broker = await createZGComputeNetworkBroker(wallet) as any;
  const services = await broker.inference.listService();

  console.log(`\nAvailable providers (${services.length}):\n`);
  for (const s of services) {
    console.log(`  Address : ${s.provider}`);
    console.log(`  Model   : ${s.model}`);
    console.log(`  URL     : ${s.url}`);
    console.log(`  Type    : ${s.serviceType}`);
    console.log();
  }
}

main().catch(console.error);
