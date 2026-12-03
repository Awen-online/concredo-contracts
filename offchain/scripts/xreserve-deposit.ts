// Get Circle's USDCx on Cardano preprod: deposit testnet USDC on Ethereum
// Sepolia into Circle xReserve, which mints USDCx to a Cardano address.
// Follows Circle's tutorial (developers.circle.com/xreserve/tutorials/deposit-usdc-into-xreserve).
//
//   npm run xreserve                              dry run: balances, encoded call, simulation
//   npm run xreserve -- --submit                  approve (if needed) and deposit
//   options: --to addr_test1...   Cardano recipient (default: the preprod test wallet)
//            --usdc 20            amount of USDC (default 20)
//            --max-fee 10         most USDC Circle may take as the Cardano-side fee (default 10)
//            --from 0x...         Sepolia address for a dry run without a key
//
// The Sepolia key is read from SEPOLIA_PRIVATE_KEY in offchain/.env, or else
// from keys/sepolia-wallet.json (both gitignored; the wallet was made for this
// and holds only test funds). It is never printed. SEPOLIA_RPC_URL overrides
// the public RPC.
//
// Nothing is transferred to an address: `approve` lets xReserve take the USDC,
// then `depositToRemote` takes it and names the Cardano recipient.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getAddressDetails } from "@lucid-evolution/lucid";
import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  formatEther,
  formatUnits,
  http,
  parseUnits,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { KEYS_DIR } from "../src/config.js";

// Circle xReserve, Ethereum Sepolia (developers.circle.com/xreserve/references/supported-blockchains-and-domains)
const XRESERVE: Address = "0x008888878f94C0d87defdf0B07f46B93C1934442";
const USDC: Address = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const CARDANO_DOMAIN = 10004;
const USDCX_PREPROD = "31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf665553444378";

const xReserveAbi = [{
  type: "function",
  name: "depositToRemote",
  stateMutability: "nonpayable",
  inputs: [
    { name: "value", type: "uint256" },
    { name: "remoteDomain", type: "uint32" },
    { name: "remoteRecipient", type: "bytes32" },
    { name: "localToken", type: "address" },
    { name: "maxFee", type: "uint256" },
    { name: "hookData", type: "bytes" },
  ],
  outputs: [],
}] as const;

const args = process.argv.slice(2);
const submit = args.includes("--submit");
const flag = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);

// Cardano recipient: [4-byte tag][28-byte payment credential]; a base address
// adds its stake credential in hookData (66 zero bytes, tag, 28 bytes).
const to = flag("--to") ?? (JSON.parse(readFileSync(path.join(KEYS_DIR, "preprod-wallet.json"), "utf8")) as { address: string }).address;
const d = getAddressDetails(to);
if (d.networkId !== 0 || !to.startsWith("addr_test")) throw new Error(`${to} is not a preprod address`);
if (!d.paymentCredential) throw new Error(`${to} has no payment credential`);
const remoteRecipient = `0x${d.paymentCredential.type === "Script" ? "00000002" : "00000001"}${d.paymentCredential.hash}` as Hex;
const hookData = (d.type === "Base" && d.stakeCredential
  ? `0x${"00".repeat(66)}${d.stakeCredential.type === "Script" ? "02" : "01"}${d.stakeCredential.hash}`
  : "0x") as Hex;
if (!["Base", "Enterprise"].includes(d.type)) throw new Error(`xReserve takes base or enterprise addresses, not ${d.type}`);

const value = parseUnits(flag("--usdc") ?? "20", 6);
const maxFee = parseUnits(flag("--max-fee") ?? "10", 6);

const rpc = http(process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com");
const pub = createPublicClient({ chain: sepolia, transport: rpc });
const walletFile = path.join(KEYS_DIR, "sepolia-wallet.json");
const key = process.env.SEPOLIA_PRIVATE_KEY?.trim()
  || (existsSync(walletFile) ? (JSON.parse(readFileSync(walletFile, "utf8")) as { privateKey: string }).privateKey : undefined);
const account = key ? privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex) : undefined;
const from = (account?.address ?? flag("--from")) as Address | undefined;
if (!from) throw new Error("set SEPOLIA_PRIVATE_KEY in offchain/.env or add keys/sepolia-wallet.json, or pass --from 0x... for a dry run");

console.log(`Cardano to    : ${to} (${d.type})`);
console.log(`remoteRecipient: ${remoteRecipient}`);
console.log(`hookData      : ${hookData}`);
console.log(`deposit       : ${formatUnits(value, 6)} USDC, max fee ${formatUnits(maxFee, 6)} USDC, domain ${CARDANO_DOMAIN}`);
console.log(`Sepolia from  : ${from}`);

const [eth, usdc, allowance] = await Promise.all([
  pub.getBalance({ address: from }),
  pub.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [from] }),
  pub.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [from, XRESERVE] }),
]);
console.log(`balances      : ${formatEther(eth)} ETH, ${formatUnits(usdc, 6)} USDC, allowance to xReserve ${formatUnits(allowance, 6)}`);
if (eth === 0n) throw new Error("no Sepolia ETH for gas");
if (usdc < value) throw new Error("not enough Sepolia USDC; claim some at https://faucet.circle.com (Ethereum Sepolia)");

const deposit = { address: XRESERVE, abi: xReserveAbi, functionName: "depositToRemote", args: [value, CARDANO_DOMAIN, remoteRecipient, USDC, maxFee, hookData], account: from } as const;
if (allowance >= value) {
  await pub.simulateContract(deposit);
  console.log("simulation    : depositToRemote would succeed");
} else {
  console.log("simulation    : approve needed first; depositToRemote is simulated after it");
}

if (!submit) {
  console.log("dry run       : nothing sent. Rerun with --submit.");
  process.exit(0);
}
if (!account) throw new Error("--submit needs SEPOLIA_PRIVATE_KEY in offchain/.env or keys/sepolia-wallet.json");

const wallet = createWalletClient({ account, chain: sepolia, transport: rpc });
if (allowance < value) {
  const h = await wallet.writeContract({ address: USDC, abi: erc20Abi, functionName: "approve", args: [XRESERVE, value] });
  console.log(`approve       : https://sepolia.etherscan.io/tx/${h}`);
  const r = await pub.waitForTransactionReceipt({ hash: h });
  if (r.status !== "success") throw new Error("approve failed");
  await pub.simulateContract(deposit);
}
const h = await wallet.writeContract({ ...deposit, account });
console.log(`deposit       : https://sepolia.etherscan.io/tx/${h}`);
const r = await pub.waitForTransactionReceipt({ hash: h });
console.log(`status        : ${r.status}`);
console.log(`next          : watch ${to} on https://preprod.cardanoscan.io for ${USDCX_PREPROD}`);
