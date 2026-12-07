// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "../interfaces/aave/IAaveV3Pool.sol";

/// @notice Aave V3 variable debt token model: balances, credit delegation and EIP-712 `delegationWithSig`
///         mirroring `DebtTokenBase` (typehash, domain `(name, "1", chainid, this)`, ecrecover, nonces).
contract MockVariableDebtToken {
    bytes32 public constant DELEGATION_WITH_SIG_TYPEHASH =
        keccak256("DelegationWithSig(address delegatee,uint256 value,uint256 nonce,uint256 deadline)");

    address public immutable pool;
    string public name;
    uint256 public scaledTotalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => uint256) public nonces;
    mapping(address => mapping(address => uint256)) internal _borrowAllowances;

    constructor(string memory name_) {
        pool = msg.sender;
        name = name_;
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                    keccak256(bytes(name)),
                    keccak256("1"),
                    block.chainid,
                    address(this)
                )
            );
    }

    function approveDelegation(address delegatee, uint256 amount) external {
        _borrowAllowances[msg.sender][delegatee] = amount;
    }

    function borrowAllowance(address fromUser, address toUser) external view returns (uint256) {
        return _borrowAllowances[fromUser][toUser];
    }

    function delegationWithSig(
        address delegator,
        address delegatee,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        require(delegator != address(0), "ZERO_ADDRESS_NOT_VALID");
        require(block.timestamp <= deadline, "INVALID_EXPIRATION");
        uint256 nonce = nonces[delegator];
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                DOMAIN_SEPARATOR(),
                keccak256(abi.encode(DELEGATION_WITH_SIG_TYPEHASH, delegatee, value, nonce, deadline))
            )
        );
        require(delegator == ecrecover(digest, v, r, s), "INVALID_SIGNATURE");
        nonces[delegator] = nonce + 1;
        _borrowAllowances[delegator][delegatee] = value;
    }

    function mint(address user, address onBehalfOf, uint256 amount) external {
        require(msg.sender == pool, "ONLY_POOL");
        if (user != onBehalfOf) {
            uint256 allowed = _borrowAllowances[onBehalfOf][user];
            require(allowed >= amount, "INSUFFICIENT_BORROW_ALLOWANCE");
            _borrowAllowances[onBehalfOf][user] = allowed - amount;
        }
        balanceOf[onBehalfOf] += amount;
        scaledTotalSupply += amount;
    }
}

/**
 * @notice Aave V3 Pool model for router tests: supply / borrow with credit delegation, account data priced in
 *         8-decimal base currency, a variable borrow index that accrues at a settable rate, and the reserve
 *         views `CumulativeIndexBorrowAave` reads. Supplied collateral always counts (auto-enabled), no aTokens.
 */
contract MockAaveV3LendingPool {
    using SafeERC20 for IERC20;

    uint256 internal constant RAY = 1e27;
    uint256 internal constant WAD = 1e18;
    uint256 internal constant YEAR = 365 days;

    struct Reserve {
        bool listed;
        uint256 price; // base currency (8 decimals) per whole token
        uint256 ltvBps;
        uint256 liquidationThresholdBps;
        uint256 variableBorrowRateWad;
        uint256 indexAnchor; // RAY
        uint256 anchorTime;
        MockVariableDebtToken debtToken;
    }

    mapping(address => Reserve) public reserves;
    address[] public reserveList;
    mapping(address => mapping(address => uint256)) public collateralOf; // user => asset => amount
    mapping(address => mapping(address => uint256)) public debtOf; // user => asset => principal

    function listReserve(address asset, uint256 price, uint256 ltvBps, uint256 liquidationThresholdBps) external {
        Reserve storage r = reserves[asset];
        require(!r.listed, "LISTED");
        r.listed = true;
        r.price = price;
        r.ltvBps = ltvBps;
        r.liquidationThresholdBps = liquidationThresholdBps;
        r.indexAnchor = RAY;
        r.anchorTime = block.timestamp;
        r.debtToken = new MockVariableDebtToken(string.concat("Variable Debt ", IERC20Metadata(asset).symbol()));
        reserveList.push(asset);
    }

    function setPrice(address asset, uint256 price) external {
        reserves[asset].price = price;
    }

    function setVariableBorrowRate(address asset, uint256 rateWad) external {
        Reserve storage r = reserves[asset];
        r.indexAnchor = _index(r);
        r.anchorTime = block.timestamp;
        r.variableBorrowRateWad = rateWad;
    }

    function debtTokenOf(address asset) external view returns (address) {
        return address(reserves[asset].debtToken);
    }

    // ── Pool actions ─────────────────────────────────────────────────

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        require(reserves[asset].listed, "NOT_LISTED");
        IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
        collateralOf[onBehalfOf][asset] += amount;
    }

    function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16, address onBehalfOf) external {
        Reserve storage r = reserves[asset];
        require(r.listed, "NOT_LISTED");
        require(interestRateMode == 2, "INVALID_INTEREST_RATE_MODE");
        r.debtToken.mint(msg.sender, onBehalfOf, amount);
        debtOf[onBehalfOf][asset] += amount;
        (, , , , , uint256 hf) = getUserAccountData(onBehalfOf);
        require(hf >= WAD, "HEALTH_FACTOR_LOWER_THAN_LIQUIDATION_THRESHOLD");
        IERC20(asset).safeTransfer(msg.sender, amount);
    }

    // ── Views ────────────────────────────────────────────────────────

    function getReserveData(address asset) external view returns (IAaveV3Pool.ReserveDataLegacy memory data) {
        Reserve storage r = reserves[asset];
        if (!r.listed) return data;
        data.variableBorrowIndex = uint128(r.indexAnchor);
        data.currentVariableBorrowRate = uint128(r.variableBorrowRateWad * 1e9);
        data.lastUpdateTimestamp = uint40(r.anchorTime);
        data.variableDebtTokenAddress = address(r.debtToken);
    }

    function getReserveNormalizedVariableDebt(address asset) external view returns (uint256) {
        return _index(reserves[asset]);
    }

    function getUserAccountData(
        address user
    )
        public
        view
        returns (
            uint256 totalCollateralBase,
            uint256 totalDebtBase,
            uint256 availableBorrowsBase,
            uint256 currentLiquidationThreshold,
            uint256 ltv,
            uint256 healthFactor
        )
    {
        uint256 weightedLt;
        uint256 weightedLtv;
        for (uint256 i; i < reserveList.length; ++i) {
            address asset = reserveList[i];
            Reserve storage r = reserves[asset];
            uint256 unit = 10 ** IERC20Metadata(asset).decimals();
            uint256 coll = collateralOf[user][asset];
            if (coll != 0) {
                uint256 value = (coll * r.price) / unit;
                totalCollateralBase += value;
                weightedLt += value * r.liquidationThresholdBps;
                weightedLtv += value * r.ltvBps;
            }
            uint256 debt = debtOf[user][asset];
            if (debt != 0) totalDebtBase += (debt * r.price) / unit;
        }
        if (totalCollateralBase != 0) {
            currentLiquidationThreshold = weightedLt / totalCollateralBase;
            ltv = weightedLtv / totalCollateralBase;
        }
        uint256 maxDebt = (totalCollateralBase * ltv) / 10_000;
        availableBorrowsBase = maxDebt > totalDebtBase ? maxDebt - totalDebtBase : 0;
        healthFactor = totalDebtBase == 0
            ? type(uint256).max
            : (totalCollateralBase * currentLiquidationThreshold * WAD) / (10_000 * totalDebtBase);
    }

    function _index(Reserve storage r) internal view returns (uint256) {
        return
            r.indexAnchor + (r.indexAnchor * r.variableBorrowRateWad * (block.timestamp - r.anchorTime)) / (WAD * YEAR);
    }
}
