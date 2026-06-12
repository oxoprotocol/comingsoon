const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const manifestPath = path.join(root, "deployments", "sepolia.json");
const frontendManifestPath = path.join(root, "frontend", "deployments", "sepolia.json");
const appPath = path.join(root, "frontend", "app.html");
const reservesPath = path.join(root, "frontend", "reserves.html");
const whitepaperPath = path.join(root, "frontend", "whitepaper.html");
const backendPath = path.join(root, "backend", "server.js");
const stakingPath = path.join(root, "deployment-staking.txt");
const scriptPaths = [
  path.join(root, "scripts", "authorize_new_bridge.js"),
  path.join(root, "scripts", "deploy_flashexit.js"),
  path.join(root, "scripts", "setup_staking.js"),
  path.join(root, "scripts", "fund_rewards.js"),
  path.join(root, "scripts", "deploy_v2_utility.js"),
];

const aliases = {
  oxoBTC: ["TOKEN_ADDRESS", "OXOBTC_TOKEN_ADDRESS", "OXOBTC_ADDRESS"],
  oxo: ["OXO_TOKEN_ADDRESS", "OXO_ADDRESS"],
  bridge: ["BRIDGE_ADDRESS", "BRIDGE_CONTRACT_ADDRESS"],
  staking: ["STAKING_ADDRESS", "STAKING_CONTRACT_ADDRESS"],
  lending: ["LENDING_ADDRESS"],
  treasury: ["TREASURY_ADDRESS", "TREASURY_CONTRACT_ADDRESS"],
  flashExit: ["FLASH_EXIT_ADDRESS", "FLASHEXIT_ADDRESS"],
  rollup: ["ROLLUP_ADDRESS", "ROLLUP_CONTRACT_ADDRESS"],
  factory: ["OXO_SWAP_FACTORY_ADDRESS", "FACTORY_ADDRESS"],
  router: ["OXO_SWAP_ROUTER_ADDRESS", "ROUTER_ADDRESS"],
  weth: ["WETH_ADDRESS"],
};

const whitepaperLabels = {
  "oxoBTC Token": "oxoBTC",
  "OXO Token": "oxo",
  BridgeV3: "bridge",
  "OXO Swap Factory": "factory",
  "OXO Swap Router": "router",
  "OXO Lending": "lending",
  "OXO Staking": "staking",
  "Protocol Treasury": "treasury",
  "Flash Exit": "flashExit",
  "OXO Rollup": "rollup",
  "ZK Verifier (test/dev)": "zkVerifier",
};

function readManifest() {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  return manifest;
}

function validateFrontendManifest(rootManifest, failures) {
  if (!fs.existsSync(frontendManifestPath)) {
    failures.push("frontend/deployments/sepolia.json missing");
    return;
  }
  const frontendManifest = JSON.parse(fs.readFileSync(frontendManifestPath, "utf8"));
  if (JSON.stringify(frontendManifest) !== JSON.stringify(rootManifest)) {
    failures.push("frontend/deployments/sepolia.json must match deployments/sepolia.json");
  }
}

function validateManifestSchema(manifest, failures) {
  if (manifest.network !== "sepolia") failures.push("manifest.network must be sepolia");
  if (manifest.chainId !== 11155111) failures.push("manifest.chainId must be 11155111");
  if (!manifest.contracts || typeof manifest.contracts !== "object") {
    failures.push("manifest.contracts missing");
    return;
  }
  for (const key of ["oxoBTC", "oxo", "bridge", "staking", "treasury", "flashExit", "rollup", "factory", "router", "weth"]) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(manifest.contracts[key] || "")) {
      failures.push(`manifest.contracts.${key} missing or invalid`);
    }
  }
}

function parseKeyValueFile(file) {
  if (!fs.existsSync(file)) return {};
  return fs.readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && line.includes("="))
    .reduce((acc, line) => {
      const idx = line.indexOf("=");
      acc[line.slice(0, idx)] = line.slice(idx + 1);
      return acc;
    }, {});
}

function parseFrontendConfig() {
  return parseJsAddressAssignments(appPath);
}

function parseJsAddressAssignments(file) {
  if (!fs.existsSync(file)) return {};
  const html = fs.readFileSync(file, "utf8");
  const config = {};
  for (const match of html.matchAll(/([A-Z0-9_]+)\s*[:=]\s*"((?:0x)?[a-fA-F0-9]{40})"/g)) {
    config[match[1]] = match[2];
  }
  return config;
}

function parseWhitepaperContractTable() {
  if (!fs.existsSync(whitepaperPath)) return {};
  const html = fs.readFileSync(whitepaperPath, "utf8");
  const rows = {};
  for (const match of html.matchAll(/<tr><td>([^<]+)<\/td><td><span class="addr">(0x[a-fA-F0-9]{40})<\/span><\/td><\/tr>/g)) {
    rows[match[1]] = match[2];
  }
  return rows;
}

function sameAddress(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function checkSource(sourceName, values, contracts, failures) {
  for (const [manifestKey, names] of Object.entries(aliases)) {
    const expected = contracts[manifestKey];
    if (!expected) continue;
    for (const name of names) {
      if (!values[name]) continue;
      if (!sameAddress(values[name], expected)) {
        failures.push(`${sourceName}.${name} != deployments/sepolia.json.contracts.${manifestKey}`);
      }
    }
  }
}

function checkWhitepaperContracts(contracts, failures) {
  const table = parseWhitepaperContractTable();
  for (const [label, manifestKey] of Object.entries(whitepaperLabels)) {
    if (!table[label]) {
      failures.push(`frontend/whitepaper.html missing contract row: ${label}`);
      continue;
    }
    if (!sameAddress(table[label], contracts[manifestKey])) {
      failures.push(`frontend/whitepaper.html ${label} != deployments/sepolia.json.contracts.${manifestKey}`);
    }
  }
}

function main() {
  const manifest = readManifest();
  const contracts = manifest.contracts || {};
  const failures = [];
  validateManifestSchema(manifest, failures);
  validateFrontendManifest(manifest, failures);

  checkSource("frontend/app.html", parseFrontendConfig(), contracts, failures);
  checkSource("frontend/reserves.html", parseJsAddressAssignments(reservesPath), contracts, failures);
  checkSource("backend/server.js", parseJsAddressAssignments(backendPath), contracts, failures);
  checkSource("deployment-staking.txt", parseKeyValueFile(stakingPath), contracts, failures);
  checkWhitepaperContracts(contracts, failures);
  for (const scriptPath of scriptPaths) {
    checkSource(path.relative(root, scriptPath), parseJsAddressAssignments(scriptPath), contracts, failures);
  }

  if (failures.length > 0) {
    console.error("Deployment manifest drift detected:");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }

  console.log("Deployment manifest addresses are consistent.");
}

main();
