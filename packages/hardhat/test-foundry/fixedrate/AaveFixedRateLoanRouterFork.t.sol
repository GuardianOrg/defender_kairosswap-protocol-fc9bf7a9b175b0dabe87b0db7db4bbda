// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import { ISwapCore } from "../../contracts/interfaces/ISwapCore.sol";
import { Types } from "../../contracts/interfaces/Types.sol";
import { AaveFixedRateLoanRouter } from "../../contracts/fixedrate/AaveFixedRateLoanRouter.sol";
import { IAaveV3Pool } from "../../contracts/fixedrate/interfaces/aave/IAaveV3Pool.sol";

interface IAaveDebtTokenSig {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function DELEGATION_WITH_SIG_TYPEHASH() external view returns (bytes32);
    function nonces(address owner) external view returns (uint256);
    function balanceOf(address user) external view returns (uint256);
}

interface IPermit2Domain {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/**
 * @notice Mainnet-fork checks for AaveFixedRateLoanRouter against the real Aave V3 Core pool, the live Kairos
 *         SwapStore and its Aave borrow-index markets. Self-skips without an RPC (CI sets none):
 *
 *         FORK_RPC_URL=<mainnet rpc> [FORK_BLOCK=<n>] forge test --match-contract AaveFixedRateLoanRouterFork -vv
 *
 *         Answers the questions the unit mocks cannot: does a supply made `onBehalfOf` the user switch the
 *         collateral on (the borrow inside the same call fails if not), does the debt token accept our
 *         `delegationWithSig` encoding, which collaterals take EIP-2612 / Permit2, and what the tx costs.
 */
contract AaveFixedRateLoanRouterForkTest is Test {
    address internal constant POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address internal constant SWAP_STORE = 0x8d271F5196Dd19E9C4A117ff8053285134582895;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant USDT = 0xdAC17F958D2ee523a2206206994597C13D831ec7;
    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address internal constant WBTC = 0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599;
    address internal constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    // CumulativeIndexBorrowAave_aave_v3_{usdc,usdt}_borrow (deployments/mainnet)
    address internal constant USDC_INDEX = 0x2beE013B25413353a35Cc8Eb1B642660724BF380;
    address internal constant USDT_INDEX = 0x6e7731F542A76eA8B6FE0630897Cc413573C7e9E;

    uint256 internal constant USER_PK = 0xA11CE;
    uint32 internal constant TERM_30D = 30 days;
    uint256 internal constant NOTIONAL = 10_000e6;

    bool internal forkReady;
    address internal user;
    AaveFixedRateLoanRouter internal router;

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 forkBlock = vm.envOr("FORK_BLOCK", uint256(0));
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);
        forkReady = true;

        user = vm.addr(USER_PK);
        address[] memory assets = new address[](2);
        address[] memory oracles = new address[](2);
        (assets[0], assets[1]) = (USDC, USDT);
        (oracles[0], oracles[1]) = (USDC_INDEX, USDT_INDEX);
        router = new AaveFixedRateLoanRouter(SWAP_STORE, POOL, WETH, PERMIT2, assets, oracles);
    }

    modifier onFork() {
        if (!forkReady) {
            vm.skip(true);
            return;
        }
        _;
    }

    function test_fork_ethCollateral_usdcLoan() public onFork {
        vm.deal(user, 10 ether);
        (bytes32 swapId, uint256 loanOut) = _open(WETH, 5 ether, USDC, _noCollateralSig(), 5 ether);
        _assertOpened(USDC, swapId, loanOut);
    }

    function test_fork_ethCollateral_usdtLoan() public onFork {
        vm.deal(user, 10 ether);
        (bytes32 swapId, uint256 loanOut) = _open(WETH, 5 ether, USDT, _noCollateralSig(), 5 ether);
        _assertOpened(USDT, swapId, loanOut);
    }

    function test_fork_wstethPermit() public onFork {
        deal(WSTETH, user, 5 ether);
        AaveFixedRateLoanRouter.CollateralSig memory cs = _eip2612(WSTETH, 5 ether);
        (bytes32 swapId, uint256 loanOut) = _open(WSTETH, 5 ether, USDC, cs, 0);
        _assertOpened(USDC, swapId, loanOut);
    }

    function test_fork_cbbtcPermit() public onFork {
        deal(CBBTC, user, 0.5e8);
        AaveFixedRateLoanRouter.CollateralSig memory cs = _eip2612(CBBTC, 0.5e8);
        (bytes32 swapId, uint256 loanOut) = _open(CBBTC, 0.5e8, USDC, cs, 0);
        _assertOpened(USDC, swapId, loanOut);
    }

    function test_fork_wbtcPermit2() public onFork {
        deal(WBTC, user, 0.5e8);
        vm.prank(user);
        IERC20(WBTC).approve(PERMIT2, type(uint256).max);
        AaveFixedRateLoanRouter.CollateralSig memory cs = _permit2(WBTC, 0.5e8, 7);
        (bytes32 swapId, uint256 loanOut) = _open(WBTC, 0.5e8, USDC, cs, 0);
        _assertOpened(USDC, swapId, loanOut);
    }

    function test_fork_settlesToUserAtMaturity() public onFork {
        vm.deal(user, 10 ether);
        (bytes32 swapId, ) = _open(WETH, 5 ether, USDC, _noCollateralSig(), 5 ether);
        uint256 before = IERC20(USDC).balanceOf(user);
        vm.warp(vm.getBlockTimestamp() + TERM_30D + 1 hours);
        bytes32 marketId = _marketFor(USDC_INDEX);
        ISwapCore(SWAP_STORE).updateMarketRateIndex(marketId);
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = swapId;
        ISwapCore(SWAP_STORE).makePayment(ids);
        assertGt(IERC20(USDC).balanceOf(user), before, "settlement payout reaches the user's wallet");
    }

    // ── Helpers ──────────────────────────────────────────────────────

    function _open(
        address collateral,
        uint256 amount,
        address borrowAsset,
        AaveFixedRateLoanRouter.CollateralSig memory cs,
        uint256 value
    ) internal returns (bytes32 swapId, uint256 loanOut) {
        AaveFixedRateLoanRouter.OpenParams memory p = AaveFixedRateLoanRouter.OpenParams({
            collateralAsset: collateral,
            collateralAmount: amount,
            borrowAsset: borrowAsset,
            borrowAmount: NOTIONAL,
            marketId: _marketFor(borrowAsset == USDC ? USDC_INDEX : USDT_INDEX),
            notional: NOTIONAL,
            rateBound: type(int256).max,
            maxTotalIn: NOTIONAL / 20,
            minHealthFactor: 1.05e18,
            deadline: vm.getBlockTimestamp() + 1 hours
        });
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegation(borrowAsset, NOTIONAL);
        vm.prank(user);
        uint256 gasBefore = gasleft();
        (swapId, loanOut) = router.openFixedRateLoan{ value: value }(p, ds, cs);
        emit log_named_uint("openFixedRateLoan gas", gasBefore - gasleft());
    }

    function _assertOpened(address borrowAsset, bytes32 swapId, uint256 loanOut) internal view {
        address debtToken = IAaveV3Pool(POOL).getReserveData(borrowAsset).variableDebtTokenAddress;
        assertApproxEqAbs(IAaveDebtTokenSig(debtToken).balanceOf(user), NOTIONAL, 2, "debt == notional (+-2 wei)");
        assertEq(IERC20(borrowAsset).balanceOf(user), loanOut, "loan delivered");
        (, address owner) = abi.decode(_swapPosition(swapId), (bytes32, address));
        assertEq(owner, user, "swap owned by user");
        (uint256 collateralBase, , , , , uint256 hf) = IAaveV3Pool(POOL).getUserAccountData(user);
        assertGt(collateralBase, 0, "supply onBehalfOf counted as collateral");
        assertGt(hf, 1e18);
        assertEq(IERC20(borrowAsset).balanceOf(address(router)), 0, "router clean");
    }

    function _swapPosition(bytes32 swapId) internal view returns (bytes memory data) {
        bool ok;
        (ok, data) = SWAP_STORE.staticcall(abi.encodeWithSignature("swapPositions(bytes32)", swapId));
        require(ok, "swapPositions");
    }

    /// @dev First live 30d BUY_FIXED market on the given reference oracle.
    function _marketFor(address referenceOracle) internal view returns (bytes32) {
        (bool ok, bytes memory data) = SWAP_STORE.staticcall(abi.encodeWithSignature("getAllMarketIds()"));
        require(ok, "getAllMarketIds");
        bytes32[] memory ids = abi.decode(data, (bytes32[]));
        for (uint256 i; i < ids.length; ++i) {
            Types.Market memory m = ISwapCore(SWAP_STORE).markets(ids[i]);
            if (
                m.referenceRateOracle == referenceOracle &&
                m.rateType == Types.RateType.BUY_FIXED &&
                m.swapTerm == TERM_30D &&
                !m.terminated
            ) return ids[i];
        }
        revert("no 30d market");
    }

    function _delegation(
        address borrowAsset,
        uint256 value
    ) internal view returns (AaveFixedRateLoanRouter.DelegationSig memory) {
        IAaveDebtTokenSig debt = IAaveDebtTokenSig(
            IAaveV3Pool(POOL).getReserveData(borrowAsset).variableDebtTokenAddress
        );
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(debt.DELEGATION_WITH_SIG_TYPEHASH(), address(router), value, debt.nonces(user), deadline)
        );
        return
            AaveFixedRateLoanRouter.DelegationSig({
                deadline: deadline,
                signature: _sign(debt.DOMAIN_SEPARATOR(), structHash)
            });
    }

    function _eip2612(
        address token,
        uint256 value
    ) internal view returns (AaveFixedRateLoanRouter.CollateralSig memory) {
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                user,
                address(router),
                value,
                IERC20Permit(token).nonces(user),
                deadline
            )
        );
        return
            AaveFixedRateLoanRouter.CollateralSig({
                kind: AaveFixedRateLoanRouter.CollateralAuth.Permit,
                nonce: 0,
                deadline: deadline,
                signature: _sign(IERC20Permit(token).DOMAIN_SEPARATOR(), structHash)
            });
    }

    function _permit2(
        address token,
        uint256 amount,
        uint256 nonce
    ) internal view returns (AaveFixedRateLoanRouter.CollateralSig memory) {
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "PermitTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline)TokenPermissions(address token,uint256 amount)"
                ),
                keccak256(abi.encode(keccak256("TokenPermissions(address token,uint256 amount)"), token, amount)),
                address(router),
                nonce,
                deadline
            )
        );
        return
            AaveFixedRateLoanRouter.CollateralSig({
                kind: AaveFixedRateLoanRouter.CollateralAuth.Permit2,
                nonce: nonce,
                deadline: deadline,
                signature: _sign(IPermit2Domain(PERMIT2).DOMAIN_SEPARATOR(), structHash)
            });
    }

    function _noCollateralSig() internal pure returns (AaveFixedRateLoanRouter.CollateralSig memory cs) {}

    function _sign(bytes32 domainSeparator, bytes32 structHash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            USER_PK,
            keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash))
        );
        return abi.encodePacked(r, s, v);
    }
}
