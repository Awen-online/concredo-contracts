// Generate a preprod test wallet into the gitignored keys/ folder at the repo root.
//
//   npm run wallet:new               writes keys/preprod-wallet.json
//   npm run wallet:new -- lender     writes keys/preprod-lender.json
//
// TEST FUNDS ONLY. The mnemonic is written in plain text to a gitignored file.
// Never reuse it on mainnet, never paste it anywhere, never commit keys/.
// Refuses to overwrite an existing file.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generateSeedPhrase, walletFromSeed } from "@lucid-evolution/lucid";
import { KEYS_DIR, loadConfig } from "../src/config.js";

const cfg = loadConfig();
const label = (process.argv[2] ?? "wallet").replace(/[^a-z0-9-]/gi, "");
const file = path.join(KEYS_DIR, `${cfg.network.toLowerCase()}-${label}.json`);

if (existsSync(file)) {
  console.error(`Refusing to overwrite ${file}. Pick another label or delete it yourself.`);
  process.exit(1);
}

const mnemonic = generateSeedPhrase(); // 24 words
const w = walletFromSeed(mnemonic, { network: cfg.network, accountIndex: 0, addressType: "Base" });

mkdirSync(KEYS_DIR, { recursive: true });
writeFileSync(
  file,
  JSON.stringify(
    {
      warning: "PREPROD TEST WALLET. Not for real funds. Do not commit or share.",
      network: cfg.network,
      createdAt: new Date().toISOString(),
      address: w.address,
      rewardAddress: w.rewardAddress,
      mnemonic,
    },
    null,
    2,
  ) + "\n",
  { mode: 0o600 },
);

console.log(`wrote   : ${file}`);
console.log(`address : ${w.address}`);
console.log(`stake   : ${w.rewardAddress}`);
console.log("next    : fund it from the testnet faucet (docs.cardano.org/cardano-testnets/tools/faucet), then `npm run tip`.");
