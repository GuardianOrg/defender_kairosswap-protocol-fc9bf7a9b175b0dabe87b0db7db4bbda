// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "../base/BaseTest.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import { CumulativeIndexBorrowAave } from "../../contracts/oracles/cumulativeIndex/CumulativeIndexBorrowAave.sol";
import { AaveFixedRateLoanRouter } from "../../contracts/fixedrate/AaveFixedRateLoanRouter.sol";
import { MockAaveV3LendingPool, MockVariableDebtToken } from "../../contracts/fixedrate/mocks/MockAaveV3LendingPool.sol";
import { MockPermit2 } from "../../contracts/fixedrate/mocks/MockPermit2.sol";
import { MockWETH9 } from "../../contracts/fixedrate/mocks/MockWETH9.sol";

/// @notice 18-decimal EIP-2612 collateral (wstETH-like).
contract TestPermitToken is ERC20Permit {
    constructor() ERC20("Wrapped liquid staked Ether 2.0", "wstETH") ERC20Permit("Wrapped liquid staked Ether 2.0") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice AaveFixedRateLoanRouter against the real SwapCore (behind SwapStore) and a real
///         `CumulativeIndexBorrowAave` reference oracle reading a modeled Aave pool.
contract AaveFixedRateLoanRouterTest is BaseTest {
    // Literal time anchor (via_ir: never derive warps from block.timestamp — see tasks/lessons.md).
    uint256 internal constant T0 = 1_700_000_000;
    uint256 internal constant USER_PK = 0xA11CE;
    uint256 internal constant NOTIONAL = 10_000e6;
    uint256 internal constant MAX_TOTAL_IN = 500e6;
    uint64 internal constant LEVERAGE = 2e18;

    MockAaveV3LendingPool internal pool;
    MockVariableDebtToken internal debtToken;
    CumulativeIndexBorrowAave internal aaveIndex;
    MockPermit2 internal permit2;
    MockWETH9 internal weth;
    TestERC20 internal wbtc;
    TestPermitToken internal wsteth;
    AaveFixedRateLoanRouter internal router;

    bytes32 internal loanMarketId; // BUY_FIXED on the Aave index
    bytes32 internal loanFloatingMarketId; // its BUY_FLOATING twin
    address internal user;

    function setUp() public override {
        vm.warp(T0);
        super.setUp();
        user = vm.addr(USER_PK);

        weth = new MockWETH9();
        wbtc = new TestERC20("Wrapped BTC", "WBTC", 8);
        wsteth = new TestPermitToken();
        permit2 = new MockPermit2();

        pool = new MockAaveV3LendingPool();
        pool.listReserve(address(token), 1e8, 0, 0);
        pool.listReserve(address(weth), 3_000e8, 8_000, 8_250);
        pool.listReserve(address(wbtc), 60_000e8, 7_300, 7_800);
        pool.listReserve(address(wsteth), 3_500e8, 7_500, 8_000);
        pool.setVariableBorrowRate(address(token), 0.05e18);
        token.mint(address(pool), 100_000_000e6);
        debtToken = MockVariableDebtToken(pool.debtTokenOf(address(token)));

        aaveIndex = new CumulativeIndexBorrowAave(address(pool), address(token), "Aave V3 test USDC borrow index");
        (loanMarketId, loanFloatingMarketId) = _createMarket(address(aaveIndex), LEVERAGE);
        _supplyCollateral(lp1, loanMarketId, 1_000_000e6);

        address[] memory assets = new address[](1);
        address[] memory oracles = new address[](1);
        assets[0] = address(token);
        oracles[0] = address(aaveIndex);
        router = new AaveFixedRateLoanRouter(
            address(swapCore),
            address(pool),
            address(weth),
            address(permit2),
            assets,
            oracles
        );
    }

    // ── Happy paths ─────────────────────────────────────────────────

    function test_nativeEth_opensLoanAndSwapForCaller() public {
        vm.deal(user, 10 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);

        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        vm.prank(user);
        (bytes32 swapId, uint256 loanOut) = router.openFixedRateLoan{ value: 5 ether }(p, ds, _noCollateralSig());

        assertEq(pool.collateralOf(user, address(weth)), 5 ether, "collateral supplied for user");
        assertEq(pool.debtOf(user, address(token)), NOTIONAL, "debt == notional");
        assertEq(_swapOwner(swapId), user, "swap owned by user");
        assertEq(token.balanceOf(user), loanOut, "loan delivered to user");
        (uint256 collateral, uint256 notional, , ) = _getSwapState(swapId);
        assertEq(notional, NOTIONAL, "swap notional");
        assertGt(collateral, 0);
        assertLt(NOTIONAL - loanOut, MAX_TOTAL_IN, "upfront cost within maxTotalIn");
        _assertRouterClean();
    }

    function test_permitCollateral_eip2612() public {
        wsteth.mint(user, 4 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(wsteth), 4 ether);
        AaveFixedRateLoanRouter.CollateralSig memory cs = _eip2612Sig(4 ether, T0 + 1 hours);
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);

        vm.prank(user);
        router.openFixedRateLoan(p, ds, cs);

        assertEq(pool.collateralOf(user, address(wsteth)), 4 ether);
        assertEq(wsteth.allowance(user, address(router)), 0, "permit consumed exactly");
        _assertRouterClean();
    }

    function test_permit2Collateral() public {
        wbtc.mint(user, 1e8);
        vm.prank(user);
        wbtc.approve(address(permit2), type(uint256).max); // the one-time Permit2 approval users already hold
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(wbtc), 0.5e8);
        AaveFixedRateLoanRouter.CollateralSig memory cs = _permit2Sig(address(wbtc), 0.5e8, 42, T0 + 1 hours);
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);

        vm.prank(user);
        router.openFixedRateLoan(p, ds, cs);

        assertEq(pool.collateralOf(user, address(wbtc)), 0.5e8);
        assertEq(wbtc.balanceOf(user), 0.5e8);
        _assertRouterClean();
    }

    function test_allowanceCollateral_andOnChainDelegation() public {
        wbtc.mint(user, 1e8);
        vm.startPrank(user);
        wbtc.approve(address(router), 0.5e8);
        debtToken.approveDelegation(address(router), NOTIONAL); // smart-wallet path: no signature
        router.openFixedRateLoan(_params(address(wbtc), 0.5e8), _noDelegationSig(), _noCollateralSig());
        vm.stopPrank();

        assertEq(pool.debtOf(user, address(token)), NOTIONAL);
        assertEq(debtToken.borrowAllowance(user, address(router)), 0, "delegation consumed");
        _assertRouterClean();
    }

    function test_hedgeExistingDebt_borrowsOnlyTheSwapCost() public {
        // An existing Aave loan opened directly by the user.
        vm.deal(user, 10 ether);
        vm.startPrank(user);
        weth.deposit{ value: 5 ether }();
        weth.approve(address(pool), 5 ether);
        pool.supply(address(weth), 5 ether, user, 0);
        pool.borrow(address(token), NOTIONAL, 2, 0, user);
        vm.stopPrank();

        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(0), 0);
        p.borrowAmount = MAX_TOTAL_IN; // borrow just the swap's upfront cost
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(MAX_TOTAL_IN, T0 + 1 hours);
        vm.prank(user);
        (bytes32 swapId, uint256 loanOut) = router.openFixedRateLoan(p, ds, _noCollateralSig());

        (, uint256 notional, , ) = _getSwapState(swapId);
        assertEq(notional, NOTIONAL, "existing debt hedged");
        assertEq(pool.debtOf(user, address(token)), NOTIONAL + MAX_TOTAL_IN);
        assertEq(token.balanceOf(user), NOTIONAL + loanOut, "unused cost refunded to user");
        _assertRouterClean();
    }

    function test_frontRunDelegationSignature_stillSucceeds() public {
        vm.deal(user, 10 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        (uint8 v, bytes32 r, bytes32 s) = _split(ds.signature);
        debtToken.delegationWithSig(user, address(router), p.borrowAmount, ds.deadline, v, r, s); // griefer

        vm.prank(user);
        router.openFixedRateLoan{ value: 5 ether }(p, ds, _noCollateralSig());
        assertEq(pool.debtOf(user, address(token)), NOTIONAL);
    }

    function test_frontRunPermit_stillSucceeds() public {
        wsteth.mint(user, 4 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(wsteth), 4 ether);
        AaveFixedRateLoanRouter.CollateralSig memory cs = _eip2612Sig(4 ether, T0 + 1 hours);
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        (uint8 v, bytes32 r, bytes32 s) = _split(cs.signature);
        wsteth.permit(user, address(router), 4 ether, cs.deadline, v, r, s); // griefer consumes the nonce first

        vm.prank(user);
        router.openFixedRateLoan(p, ds, cs);
        assertEq(pool.collateralOf(user, address(wsteth)), 4 ether);
    }

    /// @dev A smart-contract wallet's (non-65-byte) signature is ignored rather than reverting, so an on-chain
    ///      delegation made in the same batch still carries the call.
    function test_nonEcdsaSignature_fallsBackToOnChainDelegation() public {
        vm.deal(user, 10 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);
        AaveFixedRateLoanRouter.DelegationSig memory erc1271Like = AaveFixedRateLoanRouter.DelegationSig({
            deadline: T0 + 1 hours,
            signature: new bytes(96)
        });

        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(AaveFixedRateLoanRouter.InsufficientCreditDelegation.selector, 0, NOTIONAL)
        );
        router.openFixedRateLoan{ value: 5 ether }(p, erc1271Like, _noCollateralSig());

        vm.startPrank(user);
        debtToken.approveDelegation(address(router), NOTIONAL);
        router.openFixedRateLoan{ value: 5 ether }(p, erc1271Like, _noCollateralSig());
        vm.stopPrank();
        assertEq(pool.debtOf(user, address(token)), NOTIONAL);
    }

    function test_enforcesRateBound() public {
        vm.deal(user, 10 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);
        p.rateBound = 1; // below any live quote
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        vm.prank(user);
        vm.expectRevert(Errors.E510.selector);
        router.openFixedRateLoan{ value: 5 ether }(p, ds, _noCollateralSig());
    }

    /// @dev SwapCore refunds an undeliverable protocol fee to its caller — the router — and the balance-delta
    ///      payout must pass it on to the user.
    function test_protocolFeeRefundReachesUser() public {
        address multisig = makeAddr("multisig");
        admin.setProtocolMultisig(multisig);
        admin.queueProtocolFeeRate(0.01e18);
        uint256 t1 = T0 + 3 days;
        vm.warp(t1);
        admin.activateProtocolFeeRate();
        vm.mockCall(address(token), abi.encodeWithSelector(IERC20.transfer.selector, multisig), abi.encode(false));

        vm.deal(user, 10 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);
        p.deadline = t1 + 1 hours;
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, t1 + 1 hours);
        vm.prank(user);
        (bytes32 swapId, uint256 loanOut) = router.openFixedRateLoan{ value: 5 ether }(p, ds, _noCollateralSig());

        (uint256 collateral, , , ) = _getSwapState(swapId);
        uint256 bounty = (collateral * DEFAULT_LIQ_INCENTIVE) / WAD;
        assertEq(loanOut, NOTIONAL - collateral - bounty, "only collateral + bounty kept; fee refunded to user");
        assertEq(token.balanceOf(user), loanOut);
        _assertRouterClean();
    }

    function test_permit2SignatureUnusableByAnotherCaller() public {
        wbtc.mint(user, 1e8);
        vm.prank(user);
        wbtc.approve(address(permit2), type(uint256).max);
        AaveFixedRateLoanRouter.CollateralSig memory cs = _permit2Sig(address(wbtc), 0.5e8, 42, T0 + 1 hours);

        // The attacker replays the user's Permit2 signature: Permit2 checks it against the caller (owner = msg.sender).
        address attacker = makeAddr("attacker");
        vm.prank(attacker);
        debtToken.approveDelegation(address(router), NOTIONAL);
        vm.prank(attacker);
        vm.expectRevert("InvalidSigner");
        router.openFixedRateLoan(_params(address(wbtc), 0.5e8), _noDelegationSig(), cs);
        assertEq(wbtc.balanceOf(user), 1e8, "victim's collateral untouched");
    }

    // ── Access control ───────────────────────────────────────────────

    function test_thirdPartyCannotSpendAnotherUsersDelegation() public {
        vm.prank(user);
        debtToken.approveDelegation(address(router), type(uint256).max);
        address attacker = makeAddr("attacker");
        vm.deal(attacker, 10 ether);

        // The router only ever borrows for msg.sender, so the attacker would need their own delegation.
        vm.prank(attacker);
        vm.expectRevert(
            abi.encodeWithSelector(AaveFixedRateLoanRouter.InsufficientCreditDelegation.selector, 0, NOTIONAL)
        );
        router.openFixedRateLoan{ value: 5 ether }(
            _params(address(weth), 5 ether),
            _noDelegationSig(),
            _noCollateralSig()
        );
        assertEq(pool.debtOf(user, address(token)), 0, "victim untouched");
    }

    function test_badDelegationSignature_revertsWithCustomError() public {
        vm.deal(user, 10 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount + 1, T0 + 1 hours);

        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(AaveFixedRateLoanRouter.InsufficientCreditDelegation.selector, 0, NOTIONAL)
        );
        router.openFixedRateLoan{ value: 5 ether }(p, ds, _noCollateralSig());
    }

    function test_collateralWithoutAllowance_revertsWithCustomError() public {
        wbtc.mint(user, 1e8);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(wbtc), 0.5e8);
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(AaveFixedRateLoanRouter.InsufficientCollateralAllowance.selector, 0, 0.5e8)
        );
        router.openFixedRateLoan(p, ds, _noCollateralSig());
    }

    // ── Market validation ────────────────────────────────────────────

    function test_rejectsMarketOnOtherRateSource() public {
        _expectOpenRevert(_withMarket(fixedMarketId), AaveFixedRateLoanRouter.UnsupportedRateSource.selector);
    }

    function test_rejectsSpoofedAaveOracle() public {
        // Same pool/asset views as the real oracle, but not the allowlisted instance.
        CumulativeIndexBorrowAave lookalike = new CumulativeIndexBorrowAave(address(pool), address(token), "spoof");
        (bytes32 spoofMarket, ) = _createMarket(address(lookalike), LEVERAGE);
        _expectOpenRevert(_withMarket(spoofMarket), AaveFixedRateLoanRouter.UnsupportedRateSource.selector);
    }

    function test_rejectsBuyFloatingMarket() public {
        _expectOpenRevert(_withMarket(loanFloatingMarketId), AaveFixedRateLoanRouter.NotFixedRateMarket.selector);
    }

    function test_rejectsUnknownMarket() public {
        _expectOpenRevert(_withMarket(keccak256("nope")), AaveFixedRateLoanRouter.UnknownMarket.selector);
    }

    function test_rejectsBorrowAssetThatIsNotTheSwapToken() public {
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);
        p.borrowAsset = address(wbtc);
        _expectOpenRevert(p, AaveFixedRateLoanRouter.MarketAssetMismatch.selector);
    }

    function test_constructorRejectsOracleForAnotherReserve() public {
        address[] memory assets = new address[](1);
        address[] memory oracles = new address[](1);
        assets[0] = address(wbtc);
        oracles[0] = address(aaveIndex); // reads the USDC reserve
        vm.expectRevert(
            abi.encodeWithSelector(AaveFixedRateLoanRouter.OracleMismatch.selector, address(wbtc), address(aaveIndex))
        );
        new AaveFixedRateLoanRouter(address(swapCore), address(pool), address(weth), address(permit2), assets, oracles);
    }

    // ── Input validation ─────────────────────────────────────────────

    function test_rejectsExpiredDeadline() public {
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);
        p.deadline = T0 - 1;
        _expectOpenRevert(p, AaveFixedRateLoanRouter.Expired.selector);
    }

    function test_rejectsCollateralEqualToBorrowAsset() public {
        _expectOpenRevert(_params(address(token), 1_000e6), AaveFixedRateLoanRouter.CollateralIsBorrowAsset.selector);
    }

    function test_rejectsEthWithNonWethCollateral() public {
        vm.deal(user, 10 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(wbtc), 5 ether);
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        vm.prank(user);
        vm.expectRevert(AaveFixedRateLoanRouter.InvalidNativeCollateral.selector);
        router.openFixedRateLoan{ value: 5 ether }(p, ds, _noCollateralSig());
    }

    function test_rejectsEthAmountMismatch() public {
        vm.deal(user, 10 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 0);
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        vm.prank(user);
        vm.expectRevert(AaveFixedRateLoanRouter.InvalidNativeCollateral.selector);
        router.openFixedRateLoan{ value: 1 ether }(p, ds, _noCollateralSig());
    }

    function test_enforcesHealthFactorFloor() public {
        vm.deal(user, 10 ether);
        // 5 ETH * 3000 * 82.5% / 10,000 USDC ≈ 1.24 HF.
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);
        p.minHealthFactor = 1.5e18;
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        vm.prank(user);
        vm.expectPartialRevert(AaveFixedRateLoanRouter.HealthFactorTooLow.selector);
        router.openFixedRateLoan{ value: 5 ether }(p, ds, _noCollateralSig());
    }

    function test_enforcesMaxTotalIn() public {
        vm.deal(user, 10 ether);
        AaveFixedRateLoanRouter.OpenParams memory p = _params(address(weth), 5 ether);
        p.maxTotalIn = 1; // tighter than any real quote
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        vm.prank(user);
        vm.expectRevert(Errors.E513.selector);
        router.openFixedRateLoan{ value: 5 ether }(p, ds, _noCollateralSig());
    }

    // ── Helpers ──────────────────────────────────────────────────────

    function _createMarket(
        address referenceOracle,
        uint64 leverage
    ) internal returns (bytes32 fixedId, bytes32 floatId) {
        (fixedId, floatId) = swapCore.createMarket(
            referenceOracle,
            address(baseSwapRateOracle),
            address(floatingBaseSwapRateOracle),
            address(token),
            leverage,
            DEFAULT_SWAP_TERM,
            DEFAULT_UTIL_SLOPE,
            DEFAULT_KINK_UTIL,
            DEFAULT_MAX_KINK_FEE,
            true,
            DEFAULT_EARLY_EXIT_FEE,
            DEFAULT_LIQ_INCENTIVE,
            DEFAULT_NUM_BUCKETS,
            DEFAULT_BUCKET_INTERVAL,
            address(riskPremiumOracle),
            address(riskPremiumOracle),
            false,
            1,
            Types.RateConvention.Cumulative,
            0, // buyRateLimitWad
            false, // capEarlyExitGain
            address(0),
            0,
            type(uint256).max
        );
    }

    function _params(
        address collateralAsset,
        uint256 collateralAmount
    ) internal view returns (AaveFixedRateLoanRouter.OpenParams memory p) {
        p = AaveFixedRateLoanRouter.OpenParams({
            collateralAsset: collateralAsset,
            collateralAmount: collateralAmount,
            borrowAsset: address(token),
            borrowAmount: NOTIONAL,
            marketId: loanMarketId,
            notional: NOTIONAL,
            rateBound: type(int256).max,
            maxTotalIn: MAX_TOTAL_IN,
            minHealthFactor: 1.1e18,
            deadline: T0 + 1 hours
        });
    }

    function _withMarket(bytes32 marketId) internal view returns (AaveFixedRateLoanRouter.OpenParams memory p) {
        p = _params(address(weth), 5 ether);
        p.marketId = marketId;
    }

    function _expectOpenRevert(AaveFixedRateLoanRouter.OpenParams memory p, bytes4 selector) internal {
        vm.deal(user, 10 ether);
        uint256 value = p.collateralAsset == address(weth) ? p.collateralAmount : 0;
        AaveFixedRateLoanRouter.DelegationSig memory ds = _delegationSig(p.borrowAmount, T0 + 1 hours);
        vm.prank(user);
        vm.expectRevert(selector);
        router.openFixedRateLoan{ value: value }(p, ds, _noCollateralSig());
    }

    function _delegationSig(
        uint256 value,
        uint256 deadline
    ) internal view returns (AaveFixedRateLoanRouter.DelegationSig memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                debtToken.DELEGATION_WITH_SIG_TYPEHASH(),
                address(router),
                value,
                debtToken.nonces(user),
                deadline
            )
        );
        return
            AaveFixedRateLoanRouter.DelegationSig({
                deadline: deadline,
                signature: _sign(debtToken.DOMAIN_SEPARATOR(), structHash)
            });
    }

    function _eip2612Sig(
        uint256 value,
        uint256 deadline
    ) internal view returns (AaveFixedRateLoanRouter.CollateralSig memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                user,
                address(router),
                value,
                wsteth.nonces(user),
                deadline
            )
        );
        return
            AaveFixedRateLoanRouter.CollateralSig({
                kind: AaveFixedRateLoanRouter.CollateralAuth.Permit,
                nonce: 0,
                deadline: deadline,
                signature: _sign(wsteth.DOMAIN_SEPARATOR(), structHash)
            });
    }

    function _permit2Sig(
        address asset,
        uint256 amount,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (AaveFixedRateLoanRouter.CollateralSig memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                permit2.PERMIT_TRANSFER_FROM_TYPEHASH(),
                keccak256(abi.encode(permit2.TOKEN_PERMISSIONS_TYPEHASH(), asset, amount)),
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
                signature: _sign(permit2.DOMAIN_SEPARATOR(), structHash)
            });
    }

    function _noDelegationSig() internal pure returns (AaveFixedRateLoanRouter.DelegationSig memory ds) {}

    function _noCollateralSig() internal pure returns (AaveFixedRateLoanRouter.CollateralSig memory cs) {}

    function _sign(bytes32 domainSeparator, bytes32 structHash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            USER_PK,
            keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash))
        );
        return abi.encodePacked(r, s, v);
    }

    function _split(bytes memory sig) internal pure returns (uint8 v, bytes32 r, bytes32 s) {
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
    }

    function _swapOwner(bytes32 swapId) internal view returns (address owner) {
        (bool ok, bytes memory data) = address(swapCore).staticcall(
            abi.encodeWithSignature("swapPositions(bytes32)", swapId)
        );
        require(ok, "swapPositions");
        (, owner) = abi.decode(data, (bytes32, address));
    }

    function _assertRouterClean() internal view {
        address r = address(router);
        assertEq(token.balanceOf(r), 0, "router holds no loan asset");
        assertEq(weth.balanceOf(r), 0, "router holds no WETH");
        assertEq(wbtc.balanceOf(r), 0, "router holds no WBTC");
        assertEq(wsteth.balanceOf(r), 0, "router holds no wstETH");
        assertEq(r.balance, 0, "router holds no ETH");
        assertEq(token.allowance(r, address(swapCore)), 0, "no residual SwapCore allowance");
        assertEq(weth.allowance(r, address(pool)), 0, "no residual pool allowance (WETH)");
        assertEq(wbtc.allowance(r, address(pool)), 0, "no residual pool allowance (WBTC)");
        assertEq(wsteth.allowance(r, address(pool)), 0, "no residual pool allowance (wstETH)");
    }
}
