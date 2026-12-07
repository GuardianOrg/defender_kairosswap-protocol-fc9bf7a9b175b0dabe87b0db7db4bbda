// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.34;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "../interfaces/ISwapCore.sol";
import "../interfaces/Types.sol";
import "./interfaces/aave/IAaveV3Pool.sol";
import "./interfaces/aave/ICreditDelegationToken.sol";
import "./interfaces/IWETH9.sol";
import "./interfaces/IPermit2.sol";

/// @notice The two views every `CumulativeIndexBorrowAave` reference oracle exposes.
interface IAaveBorrowIndexOracle {
    function aavePool() external view returns (address);
    function asset() external view returns (address);
}

/**
 * @title AaveFixedRateLoanRouter
 * @notice Opens a fixed-rate Aave V3 loan in one transaction: supplies the caller's collateral to Aave,
 *         borrows the loan asset at Aave's variable rate on the caller's behalf, and buys a Kairos BUY_FIXED
 *         swap (pay fixed, receive the Aave variable borrow index) in the caller's name. The swap's upfront
 *         cost is paid out of the borrowed amount, so `notional` can equal the whole new debt.
 *
 *         The same entry point hedges an existing Aave loan: no collateral, `borrowAmount` covering only the
 *         swap's upfront cost, and `notional` set to the debt being fixed.
 *
 * @dev    Stateless periphery: no owner, no fees, no upgradeability, and nothing is held between calls.
 *         Security model:
 *         - The borrower, supplier, swap owner and payout recipient are ALWAYS `msg.sender`; no function
 *           takes an `onBehalfOf`/`from`. A credit delegation or token approval a user grants this router is
 *           therefore only usable by that same user, so leftover allowance cannot be spent by anyone else.
 *         - Signatures (Aave `delegationWithSig`, EIP-2612 `permit`) are applied in try/catch, so a signature
 *           front-run into the token directly does not brick the call; the resulting allowance is then checked
 *           explicitly. Permit2 transfers are signed to this router as spender and consume a unique nonce.
 *         - Only markets whose floating leg is the allowlisted Aave borrow-index oracle for the borrowed asset
 *           are accepted (`referenceOracleOf`, fixed at construction). `createMarket` is permissionless, so a
 *           market cannot be trusted on its own description of its rate source.
 *         - The borrowed-asset payout is measured as a balance delta across the borrow + buy, so a protocol-fee
 *           refund SwapCore sends to its caller reaches the user, and stray tokens never leave with them.
 *         Outside the protocol's audit/bounty scope (contracts/fixedrate — an integration, not protocol code).
 */
contract AaveFixedRateLoanRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice How the collateral pull is authorized.
    enum CollateralAuth {
        Allowance, // a prior ERC20 approval to this router
        Permit, // EIP-2612 permit signature (e.g. wstETH, cbBTC)
        Permit2 // Uniswap Permit2 SignatureTransfer (e.g. WETH, WBTC with an existing Permit2 approval)
    }

    struct OpenParams {
        /// @dev Asset supplied to Aave as collateral. Pass WETH with `msg.value` to supply native ETH.
        address collateralAsset;
        /// @dev 0 = borrow against collateral the user already has on Aave.
        uint256 collateralAmount;
        /// @dev Aave reserve borrowed at the variable rate; must be the market's swap token.
        address borrowAsset;
        /// @dev New Aave debt. New loan: == notional. Hedging existing debt: ~= maxTotalIn.
        uint256 borrowAmount;
        /// @dev Kairos BUY_FIXED market.
        bytes32 marketId;
        /// @dev Swap notional (the debt being fixed).
        uint256 notional;
        /// @dev buySwap ceiling on the all-in fixed rate (WAD).
        int256 rateBound;
        /// @dev buySwap ceiling on tokens pulled (collateral + protocol fee + liquidation bounty).
        uint256 maxTotalIn;
        /// @dev Minimum Aave health factor (WAD) after the borrow.
        uint256 minHealthFactor;
        uint256 deadline;
    }

    /// @notice Aave `delegationWithSig` over `value = borrowAmount`. Empty `signature` = rely on an existing
    ///         `approveDelegation` (e.g. smart-contract wallets, which cannot produce ecrecover signatures).
    struct DelegationSig {
        uint256 deadline;
        bytes signature;
    }

    /// @notice Collateral authorization. `Permit` signs `value = collateralAmount`; `Permit2` signs a
    ///         `PermitTransferFrom` for exactly `collateralAmount` with this router as spender.
    struct CollateralSig {
        CollateralAuth kind;
        uint256 nonce; // Permit2 only
        uint256 deadline;
        bytes signature;
    }

    uint256 private constant VARIABLE_RATE_MODE = 2;
    uint16 private constant REFERRAL_CODE = 0;

    ISwapCore public immutable SWAP_CORE;
    IAaveV3Pool public immutable POOL;
    address public immutable WETH;
    IPermit2 public immutable PERMIT2;

    /// @notice Borrow asset => the only reference-rate oracle a hedging market may use. Set once, never changed.
    mapping(address => address) public referenceOracleOf;

    event ReferenceOracleSet(address indexed borrowAsset, address indexed referenceOracle);
    event FixedRateLoanOpened(
        address indexed user,
        bytes32 indexed marketId,
        bytes32 indexed swapId,
        address collateralAsset,
        uint256 collateralAmount,
        address borrowAsset,
        uint256 borrowAmount,
        uint256 notional,
        uint256 loanOut
    );

    error ZeroAddress();
    error LengthMismatch();
    error DuplicateBorrowAsset(address borrowAsset);
    error OracleMismatch(address borrowAsset, address referenceOracle);
    error Expired();
    error ZeroAmount();
    error UnknownMarket();
    error NotFixedRateMarket();
    error MarketAssetMismatch();
    error UnsupportedRateSource();
    error CollateralIsBorrowAsset();
    error InvalidNativeCollateral();
    error InsufficientCreditDelegation(uint256 allowance, uint256 required);
    error InsufficientCollateralAllowance(uint256 allowance, uint256 required);
    error HealthFactorTooLow(uint256 healthFactor, uint256 minHealthFactor);

    constructor(
        address swapCore,
        address pool,
        address weth,
        address permit2,
        address[] memory borrowAssets,
        address[] memory referenceOracles
    ) {
        if (swapCore == address(0) || pool == address(0) || weth == address(0) || permit2 == address(0)) {
            revert ZeroAddress();
        }
        if (borrowAssets.length != referenceOracles.length) revert LengthMismatch();
        SWAP_CORE = ISwapCore(swapCore);
        POOL = IAaveV3Pool(pool);
        WETH = weth;
        PERMIT2 = IPermit2(permit2);

        for (uint256 i; i < borrowAssets.length; ++i) {
            address asset = borrowAssets[i];
            address oracle = referenceOracles[i];
            if (asset == address(0) || oracle == address(0)) revert ZeroAddress();
            if (referenceOracleOf[asset] != address(0)) revert DuplicateBorrowAsset(asset);
            // The oracle must read this pool's variable borrow index for this asset.
            if (IAaveBorrowIndexOracle(oracle).aavePool() != pool || IAaveBorrowIndexOracle(oracle).asset() != asset)
                revert OracleMismatch(asset, oracle);
            referenceOracleOf[asset] = oracle;
            emit ReferenceOracleSet(asset, oracle);
        }
    }

    /**
     * @notice Supply collateral (optional), borrow on Aave, and buy the matching fixed-rate swap, all for
     *         `msg.sender`.
     * @return swapId The Kairos swap opened in the caller's name.
     * @return loanOut Borrowed tokens delivered to the caller (borrowAmount minus the swap's upfront cost).
     */
    function openFixedRateLoan(
        OpenParams calldata p,
        DelegationSig calldata delegationSig,
        CollateralSig calldata collateralSig
    ) external payable nonReentrant returns (bytes32 swapId, uint256 loanOut) {
        if (block.timestamp > p.deadline) revert Expired();
        if (p.borrowAmount == 0 || p.notional == 0) revert ZeroAmount();
        if (p.collateralAsset == p.borrowAsset && p.collateralAmount != 0) revert CollateralIsBorrowAsset();
        _validateMarket(p.marketId, p.borrowAsset);

        _authorizeBorrow(p.borrowAsset, p.borrowAmount, delegationSig);
        _supplyCollateral(p.collateralAsset, p.collateralAmount, collateralSig);

        IERC20 borrowToken = IERC20(p.borrowAsset);
        uint256 balanceBefore = borrowToken.balanceOf(address(this));
        POOL.borrow(p.borrowAsset, p.borrowAmount, VARIABLE_RATE_MODE, REFERRAL_CODE, msg.sender);

        // buySwap pulls from this router and assigns the position to the caller. Reset the approval
        // afterwards: it only pulls what the quote needs, never more than maxTotalIn.
        borrowToken.forceApprove(address(SWAP_CORE), p.maxTotalIn);
        swapId = SWAP_CORE.buySwap(p.marketId, p.notional, msg.sender, p.rateBound, 0, p.maxTotalIn);
        borrowToken.forceApprove(address(SWAP_CORE), 0);

        loanOut = borrowToken.balanceOf(address(this)) - balanceBefore;
        if (loanOut != 0) borrowToken.safeTransfer(msg.sender, loanOut);

        (, , , , , uint256 healthFactor) = POOL.getUserAccountData(msg.sender);
        if (healthFactor < p.minHealthFactor) revert HealthFactorTooLow(healthFactor, p.minHealthFactor);

        emit FixedRateLoanOpened(
            msg.sender,
            p.marketId,
            swapId,
            p.collateralAsset,
            p.collateralAmount,
            p.borrowAsset,
            p.borrowAmount,
            p.notional,
            loanOut
        );
    }

    /// @dev The market must be a live BUY_FIXED market on `borrowAsset` whose floating leg is the allowlisted
    ///      Aave borrow index for that asset. Termination is enforced by buySwap itself (E304).
    function _validateMarket(bytes32 marketId, address borrowAsset) internal view {
        Types.Market memory market = SWAP_CORE.markets(marketId);
        if (!market.exists) revert UnknownMarket();
        if (market.rateType != Types.RateType.BUY_FIXED) revert NotFixedRateMarket();
        if (market.swapToken != borrowAsset) revert MarketAssetMismatch();
        address oracle = referenceOracleOf[borrowAsset];
        if (oracle == address(0) || market.referenceRateOracle != oracle) revert UnsupportedRateSource();
    }

    /// @dev Applies the delegation signature (if any) and requires enough credit delegation for the borrow.
    function _authorizeBorrow(address borrowAsset, uint256 amount, DelegationSig calldata sig) internal {
        ICreditDelegationToken debtToken = ICreditDelegationToken(
            POOL.getReserveData(borrowAsset).variableDebtTokenAddress
        );
        // Only a 65-byte ECDSA signature can be applied (the debt token verifies with ecrecover). Anything else — e.g.
        // an ERC-1271 smart-wallet signature — is ignored and the allowance check below decides.
        if (sig.signature.length == 65) {
            (uint8 v, bytes32 r, bytes32 s) = _splitSignature(sig.signature);
            // A front-run of the same signature already granted the allowance; the check below decides.
            try debtToken.delegationWithSig(msg.sender, address(this), amount, sig.deadline, v, r, s) {} catch {}
        }
        uint256 allowance = debtToken.borrowAllowance(msg.sender, address(this));
        if (allowance < amount) revert InsufficientCreditDelegation(allowance, amount);
    }

    /// @dev Pulls the collateral from the caller (native ETH, allowance, EIP-2612 or Permit2) and supplies it to
    ///      Aave in the caller's name. `amount == 0` supplies nothing (borrow against existing collateral).
    function _supplyCollateral(address asset, uint256 amount, CollateralSig calldata sig) internal {
        if (msg.value != 0) {
            if (asset != WETH || msg.value != amount) revert InvalidNativeCollateral();
            IWETH9(WETH).deposit{ value: msg.value }();
        } else {
            if (amount == 0) return;
            if (asset == address(0)) revert ZeroAddress();
            if (sig.kind == CollateralAuth.Permit2) {
                PERMIT2.permitTransferFrom(
                    IPermit2.PermitTransferFrom({
                        permitted: IPermit2.TokenPermissions({ token: asset, amount: amount }),
                        nonce: sig.nonce,
                        deadline: sig.deadline
                    }),
                    IPermit2.SignatureTransferDetails({ to: address(this), requestedAmount: amount }),
                    msg.sender,
                    sig.signature
                );
            } else {
                if (sig.kind == CollateralAuth.Permit && sig.signature.length == 65) {
                    (uint8 v, bytes32 r, bytes32 s) = _splitSignature(sig.signature);
                    try IERC20Permit(asset).permit(msg.sender, address(this), amount, sig.deadline, v, r, s) {} catch {}
                }
                uint256 allowance = IERC20(asset).allowance(msg.sender, address(this));
                if (allowance < amount) revert InsufficientCollateralAllowance(allowance, amount);
                IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
            }
        }
        // Aave pulls exactly `amount`, leaving no residual allowance.
        IERC20(asset).forceApprove(address(POOL), amount);
        POOL.supply(asset, amount, msg.sender, REFERRAL_CODE);
    }

    /// @dev Caller guarantees `signature.length == 65`.
    function _splitSignature(bytes calldata signature) internal pure returns (uint8 v, bytes32 r, bytes32 s) {
        r = bytes32(signature[0:32]);
        s = bytes32(signature[32:64]);
        v = uint8(signature[64]);
    }
}
