import { ethers } from "hardhat";

// Function to compute error selector
function getErrorSelector(errorSig) {
  return ethers.id(errorSig).slice(0, 10);
}

// All error signatures from Errors.sol
const errors = {
  // Configuration Errors (100-199)
  E100: "E100()",
  E101: "E101()",
  E102: "E102()",
  E103: "E103()",

  // Authorization Errors (200-299)
  E201: "E201()",
  E202: "E202()",
  E203: "E203()",
  E204: "E204()",

  // Market Errors (300-399)
  E300: "E300()",
  E301: "E301()",
  E304: "E304()",

  // Collateral Errors (400-499)
  E400: "E400()",
  E401: "E401()",
  E402: "E402()",
  E403: "E403(uint256,uint256)",
  E404: "E404()",
  E405: "E405()",
  E406: "E406()",
  E407: "E407()",
  E408: "E408()",
  E410: "E410()",
  E411: "E411()",

  // Deposit/Withdrawal Pause Errors (450-469)
  E450: "E450()",
  E451: "E451()",
  E452: "E452()",
  E453: "E453()",
  E454: "E454()",

  // Swap Errors (500-599)
  E500: "E500()",
  E501: "E501()",
  E502: "E502()",
  E505: "E505()",
  E506: "E506()",

  // Early Exit Errors (550-559)
  E550: "E550()",
  E551: "E551()",

  // Fee Errors (600-699)
  E600: "E600()",
  E601: "E601()",
  E602: "E602()",
  E603: "E603()",
  E604: "E604()",
  E605: "E605()",

  // Validation Errors (700-799)
  E702: "E702()",
};

async function main() {
  console.log("Computing error selectors...\n");
  console.log("Copy these into friendlyError.ts:\n");

  for (const [name, sig] of Object.entries(errors)) {
    const selector = getErrorSelector(sig);
    const description = getErrorDescription(name);
    console.log(`  '${selector}': '${name}: ${description}',`);
  }
}

function getErrorDescription(code) {
  const descriptions = {
    E100: "Invalid whitelist address",
    E101: "Whitelist address not set",
    E102: "Invalid admin address",
    E103: "Invalid WETH address",
    E201: "User not whitelisted",
    E202: "Not market owner",
    E203: "Not swap owner",
    E204: "Invalid role",
    E300: "Market does not exist",
    E301: "Market already exists",
    E304: "Market terminated",
    E400: "Invalid amount",
    E401: "Insufficient collateral",
    E402: "Insufficient buyer collateral",
    E403: "Insufficient buyer collateral (insufficient balance)",
    E404: "Insufficient pool collateral",
    E405: "Insufficient available collateral",
    E406: "Insufficient shares",
    E407: "No pool shares exist",
    E408: "Withdrawal too large",
    E410: "Creator cannot supply collateral",
    E411: "Creator cannot withdraw collateral",
    E450: "All LP deposits are paused",
    E451: "Market LP deposits paused",
    E452: "All LP withdrawals are paused",
    E453: "Market LP withdrawals paused",
    E454: "Buyer withdrawals paused",
    E500: "Swap does not exist",
    E501: "Swap already settled",
    E502: "Swap is expired",
    E505: "Wrong swap market",
    E506: "Cannot exit this early",
    E550: "Early exit not allowed for this market",
    E551: "Early exit already disabled",
    E600: "Fees not adjustable",
    E601: "Incorrect fee range",
    E602: "Fee too small",
    E603: "Fee cannot exceed 20%",
    E604: "Adjustment cannot exceed 10%",
    E605: "Fees not adjustable for this market",
    E702: "Trade size exceeds available liquidity",
  };
  return descriptions[code] || "Unknown error";
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
