import { parseAbi } from "viem";

/**
 * ERC20 ABI for common token operations
 */
export const ERC20_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);

/**
 * ERC4626 Vault ABI for deposit/withdraw operations
 */
export const ERC4626_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function maxWithdraw(address owner) view returns (uint256)",
  "function deposit(uint256 assets, address receiver) returns (uint256 shares)",
  "function withdraw(uint256 assets, address receiver, address owner) returns (uint256 shares)",
]);

/**
 * LP Adapter ABI — read-only functions for adapter performance data
 */
export const LP_ADAPTER_ABI = [
  {
    name: "realAssets",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "assets", type: "uint256" }],
  },
  {
    name: "marketId",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    name: "sharesInMarket",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "bytes32" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "valueInMarket",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "bytes32" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

/**
 * Oracle description ABI — single-function ABI for fetching oracle name
 */
export const ORACLE_DESCRIPTION_ABI = [
  {
    name: "description",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
] as const;

/**
 * Vault management ABI — functions for adding adapters and setting caps
 */
export const VAULT_ADAPTER_MGMT_ABI = [
  {
    name: "addAdapter",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "adapter", type: "address" }],
    outputs: [],
  },
  {
    name: "increaseAbsoluteCap",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "idData", type: "bytes" },
      { name: "newAbsoluteCap", type: "uint256" },
    ],
    outputs: [],
  },
  {
    name: "increaseRelativeCap",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "idData", type: "bytes" },
      { name: "newRelativeCap", type: "uint256" },
    ],
    outputs: [],
  },
] as const;

/**
 * Adapter factory event — shared by both buyer and market adapter factories
 */
export const ADAPTER_CREATED_EVENT_ABI = [
  {
    name: "AdapterCreated",
    type: "event",
    inputs: [
      { name: "vault", type: "address", indexed: true },
      { name: "adapter", type: "address", indexed: true },
      { name: "asset", type: "address", indexed: true },
      { name: "marketId", type: "bytes32", indexed: false },
    ],
  },
] as const;
