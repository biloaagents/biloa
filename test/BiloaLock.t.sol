// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";
import {BiloaLock} from "../src/BiloaLock.sol";

/// Payee that tries to claim the same lock again when paid, records why it failed, and keeps the payment.
contract Reenter {
    BiloaLock public lock;
    bytes32 public id;
    uint256 public secret;
    bytes public reason;
    uint256 public calls;

    function arm(BiloaLock lock_, bytes32 id_, uint256 secret_) external {
        lock = lock_;
        id = id_;
        secret = secret_;
    }

    receive() external payable {
        ++calls;
        try lock.claim(id, secret) {}
        catch (bytes memory err) {
            reason = err;
        }
    }
}

/// Contract that refuses HYPE.
contract NoHype {}

/// Runs against an Elysium mainnet fork with the real USDC and WHYPE contracts.
contract BiloaLockTest is Test {
    uint256 constant FORK_BLOCK = 11_506_000;
    uint256 constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    address constant WHYPE = 0xbA876237B0F021A6c6D852d6c26E107997cC5E81;
    address constant HYPE = address(0);
    uint256 constant MAX_USDC = 1_000e6;
    uint256 constant MAX_HYPE = 30e18;

    BiloaLock lock;
    address fee = makeAddr("fee");
    address payer = makeAddr("payer");
    address payee = makeAddr("payee");
    address keeper = makeAddr("keeper");
    uint256 secret = 0x5ec2e7;
    address point;
    uint256 lpKey = uint256(keccak256("biloa-test/lp"));
    address lp = vm.addr(lpKey);

    event Locked(
        bytes32 indexed id,
        address indexed payer,
        address indexed payee,
        address token,
        uint256 amount,
        address point,
        uint256 deadline,
        bool signed
    );
    event Claimed(bytes32 indexed id, uint256 secret, uint256 fee);
    event Refunded(bytes32 indexed id);
    event FeesSent(address indexed token, uint256 amount);

    function setUp() public {
        vm.createSelectFork("elysium", FORK_BLOCK);
        assertEq(block.chainid, 99_901);
        lock = new BiloaLock(USDC, fee, MAX_USDC, MAX_HYPE);
        point = vm.addr(secret);
        deal(USDC, payer, 10_000e6);
        vm.deal(payer, 1_000e18);
        vm.prank(payer);
        IERC20(USDC).approve(address(lock), type(uint256).max);
    }

    function _lock(address token, uint256 amount) internal returns (bytes32) {
        vm.prank(payer);
        return
            lock.lock{value: token == HYPE ? amount : 0}(payee, token, amount, point, block.timestamp + 5 minutes, "");
    }

    function _held(address token) internal view returns (uint256) {
        return token == HYPE ? address(lock).balance : IERC20(USDC).balanceOf(address(lock));
    }

    function _bal(address token, address who) internal view returns (uint256) {
        return token == HYPE ? who.balance : IERC20(USDC).balanceOf(who);
    }

    // --- point check ---

    function testFuzz_PointMatchesKey(uint256 t) public view {
        t = bound(t, 1, N - 1);
        assertEq(lock.pointOf(t), vm.addr(t));
    }

    function test_PointKnownValues() public view {
        assertEq(lock.pointOf(1), vm.addr(1));
        assertEq(lock.pointOf(2), vm.addr(2)); // s = 2*G.x mod N is above N/2
        assertEq(lock.pointOf(N - 1), vm.addr(N - 1));
        assertEq(lock.pointOf(secret), point);
        assertTrue(lock.pointOf(N - secret) != point); // -T shares x with T
    }

    function test_PointRejectsOutOfRange() public {
        vm.expectRevert(BiloaLock.BadSecret.selector);
        lock.pointOf(0);
        vm.expectRevert(BiloaLock.BadSecret.selector);
        lock.pointOf(N);
    }

    // --- happy paths ---

    function test_LockClaimUsdc() public {
        _claimFlow(USDC, 1_000e6);
    }

    function test_LockClaimHype() public {
        _claimFlow(HYPE, 12.5e18);
    }

    function _claimFlow(address token, uint256 amount) internal {
        uint256 deadline = block.timestamp + 5 minutes;
        bytes32 id = keccak256(abi.encode(payer, payee, token, amount, point, deadline));
        vm.expectEmit(address(lock));
        emit Locked(id, payer, payee, token, amount, point, deadline, false);
        assertEq(_lock(token, amount), id);
        assertEq(_held(token), amount);

        uint256 cut = amount * 3 / 10_000;
        vm.expectEmit(address(lock));
        emit Claimed(id, secret, cut);
        vm.prank(keeper);
        lock.claim(id, secret);

        assertEq(_bal(token, payee), amount - cut);
        assertEq(lock.fees(token), cut);
        assertEq(_held(token), cut);
        (,, BiloaLock.State state,,,,,) = lock.locks(id);
        assertEq(uint8(state), uint8(BiloaLock.State.Claimed));

        vm.expectEmit(address(lock));
        emit FeesSent(token, cut);
        vm.prank(keeper);
        lock.sendFees(token);
        assertEq(_bal(token, fee), cut);
        assertEq(lock.fees(token), 0);
        assertEq(_held(token), 0);
    }

    function test_RefundAfterDeadline() public {
        uint256 before = IERC20(USDC).balanceOf(payer);
        bytes32 id = _lock(USDC, 500e6);
        vm.warp(block.timestamp + 5 minutes);
        vm.expectEmit(address(lock));
        emit Refunded(id);
        vm.prank(keeper);
        lock.refund(id);
        assertEq(IERC20(USDC).balanceOf(payer), before);
        assertEq(_held(USDC), 0);
        assertEq(lock.fees(USDC), 0);
    }

    function test_RefundHype() public {
        uint256 before = payer.balance;
        bytes32 id = _lock(HYPE, 1e18);
        vm.warp(block.timestamp + 5 minutes);
        vm.expectEmit(address(lock));
        emit Refunded(id);
        lock.refund(id);
        assertEq(payer.balance, before);
        assertEq(_held(HYPE), 0);
    }

    function test_SmallAmountNoFee() public {
        bytes32 id = _lock(USDC, 3333);
        vm.expectEmit(address(lock));
        emit Claimed(id, secret, 0);
        lock.claim(id, secret);
        assertEq(IERC20(USDC).balanceOf(payee), 3333);
        assertEq(lock.fees(USDC), 0);
        vm.expectRevert(BiloaLock.BadAmount.selector);
        lock.sendFees(USDC);
    }

    function test_SendFeesNeedsFees() public {
        vm.expectRevert(BiloaLock.BadAmount.selector);
        lock.sendFees(HYPE);
        vm.expectRevert(BiloaLock.BadAmount.selector);
        lock.sendFees(WHYPE);
    }

    // --- timing ---

    function test_ClaimAtDeadlineReverts() public {
        bytes32 id = _lock(USDC, 1e6);
        vm.warp(block.timestamp + 5 minutes);
        vm.expectRevert(BiloaLock.Expired.selector);
        lock.claim(id, secret);
    }

    function test_ClaimJustBeforeDeadline() public {
        bytes32 id = _lock(USDC, 1e6);
        vm.warp(block.timestamp + 5 minutes - 1);
        lock.claim(id, secret);
    }

    function test_RefundBeforeDeadlineReverts() public {
        bytes32 id = _lock(USDC, 1e6);
        vm.warp(block.timestamp + 5 minutes - 1);
        vm.expectRevert(BiloaLock.NotExpired.selector);
        lock.refund(id);
    }

    function test_DeadlineBounds() public {
        vm.startPrank(payer);
        vm.expectRevert(BiloaLock.BadDeadline.selector);
        lock.lock(payee, USDC, 1e6, point, block.timestamp, "");
        vm.expectRevert(BiloaLock.BadDeadline.selector);
        lock.lock(payee, USDC, 1e6, point, block.timestamp + 1 hours + 1, "");
        lock.lock(payee, USDC, 1e6, point, block.timestamp + 1 hours, "");
        vm.stopPrank();
    }

    // --- single use ---

    function test_NoDoubleClaimOrRefund() public {
        bytes32 id = _lock(USDC, 1e6);
        lock.claim(id, secret);
        vm.expectRevert(BiloaLock.NotLocked.selector);
        lock.claim(id, secret);
        vm.warp(block.timestamp + 5 minutes);
        vm.expectRevert(BiloaLock.NotLocked.selector);
        lock.refund(id);
    }

    function test_NoClaimAfterRefund() public {
        bytes32 id = _lock(USDC, 1e6);
        vm.warp(block.timestamp + 5 minutes);
        lock.refund(id);
        vm.expectRevert(BiloaLock.NotLocked.selector);
        lock.refund(id);
        vm.warp(block.timestamp - 1 minutes);
        vm.expectRevert(BiloaLock.NotLocked.selector);
        lock.claim(id, secret);
    }

    function test_SameLockAfterClaimReverts() public {
        bytes32 id = _lock(USDC, 1e6);
        lock.claim(id, secret);
        vm.prank(payer);
        vm.expectRevert(BiloaLock.Exists.selector);
        lock.lock(payee, USDC, 1e6, point, block.timestamp + 5 minutes, "");
    }

    function test_UnknownIdReverts() public {
        vm.expectRevert(BiloaLock.NotLocked.selector);
        lock.claim(bytes32(uint256(1)), secret);
        vm.expectRevert(BiloaLock.NotLocked.selector);
        lock.refund(bytes32(uint256(1)));
    }

    function test_DuplicateLockReverts() public {
        _lock(USDC, 1e6);
        vm.prank(payer);
        vm.expectRevert(BiloaLock.Exists.selector);
        lock.lock(payee, USDC, 1e6, point, block.timestamp + 5 minutes, "");
    }

    function test_ReenteringPayeeCannotDoubleClaim() public {
        Reenter r = new Reenter();
        vm.prank(payer);
        bytes32 id = lock.lock{value: 1e18}(address(r), HYPE, 1e18, point, block.timestamp + 5 minutes, "");
        r.arm(lock, id, secret);
        lock.claim(id, secret);
        // The inner claim saw the lock already settled; the payee was paid once.
        assertEq(r.calls(), 1);
        assertEq(r.reason(), abi.encodeWithSelector(BiloaLock.NotLocked.selector));
        assertEq(address(r).balance, 1e18 - 1e18 * 3 / 10_000);
        assertEq(_held(HYPE), 1e18 * 3 / 10_000);
    }

    function test_PayeeRejectingHypeGetsNothingPayerRefunded() public {
        address nope = address(new NoHype());
        vm.prank(payer);
        bytes32 id = lock.lock{value: 1e18}(nope, HYPE, 1e18, point, block.timestamp + 5 minutes, "");
        vm.expectRevert(BiloaLock.TransferFailed.selector);
        lock.claim(id, secret);
        vm.warp(block.timestamp + 5 minutes);
        lock.refund(id);
        assertEq(_held(HYPE), 0);
    }

    function test_PayerRejectingHypeCannotBeRefunded() public {
        // The payer picks its own address; a contract that refuses HYPE only hurts itself.
        address nope = address(new NoHype());
        vm.deal(nope, 1e18);
        vm.prank(nope);
        bytes32 id = lock.lock{value: 1e18}(payee, HYPE, 1e18, point, block.timestamp + 5 minutes, "");
        vm.warp(block.timestamp + 5 minutes);
        vm.expectRevert(BiloaLock.TransferFailed.selector);
        lock.refund(id);
    }

    // --- secret ---

    function testFuzz_WrongSecretReverts(uint256 t) public {
        t = bound(t, 1, N - 1);
        vm.assume(t != secret);
        bytes32 id = _lock(USDC, 1e6);
        vm.expectRevert(BiloaLock.BadSecret.selector);
        lock.claim(id, t);
    }

    function test_ClaimRejectsBadSecrets() public {
        bytes32 id = _lock(USDC, 1e6);
        vm.expectRevert(BiloaLock.BadSecret.selector);
        lock.claim(id, 0);
        vm.expectRevert(BiloaLock.BadSecret.selector);
        lock.claim(id, N);
        vm.expectRevert(BiloaLock.BadSecret.selector);
        lock.claim(id, N - secret);
        vm.expectRevert(BiloaLock.BadSecret.selector);
        lock.claim(id, secret + N);
    }

    // --- inputs and caps ---

    function test_Caps() public {
        vm.startPrank(payer);
        vm.expectRevert(BiloaLock.OverCap.selector);
        lock.lock(payee, USDC, MAX_USDC + 1, point, block.timestamp + 5 minutes, "");
        vm.expectRevert(BiloaLock.OverCap.selector);
        lock.lock{value: MAX_HYPE + 1}(payee, HYPE, MAX_HYPE + 1, point, block.timestamp + 5 minutes, "");
        lock.lock{value: MAX_HYPE}(payee, HYPE, MAX_HYPE, point, block.timestamp + 5 minutes, "");
        vm.stopPrank();
    }

    function test_UnsupportedToken() public {
        vm.prank(payer);
        vm.expectRevert(BiloaLock.UnsupportedToken.selector);
        lock.lock(payee, WHYPE, 1e18, point, block.timestamp + 5 minutes, "");
        vm.prank(payer);
        vm.expectRevert(BiloaLock.UnsupportedToken.selector);
        lock.lock{value: 1e18}(payee, WHYPE, 1e18, point, block.timestamp + 5 minutes, "");
    }

    function test_BadInputs() public {
        uint256 d = block.timestamp + 5 minutes;
        vm.startPrank(payer);
        vm.expectRevert(BiloaLock.BadAddress.selector);
        lock.lock(address(0), USDC, 1e6, point, d, "");
        vm.expectRevert(BiloaLock.BadAddress.selector);
        lock.lock(payee, USDC, 1e6, address(0), d, "");
        vm.expectRevert(BiloaLock.BadAmount.selector);
        lock.lock(payee, USDC, 0, point, d, "");
        vm.expectRevert(BiloaLock.BadAmount.selector);
        lock.lock{value: 1}(payee, USDC, 1e6, point, d, "");
        vm.expectRevert(BiloaLock.BadAmount.selector);
        lock.lock{value: 1e18 - 1}(payee, HYPE, 1e18, point, d, "");
        vm.expectRevert(BiloaLock.BadAmount.selector);
        lock.lock{value: 1e18 + 1}(payee, HYPE, 1e18, point, d, "");
        vm.expectRevert(BiloaLock.BadAddress.selector);
        lock.lock(address(lock), USDC, 1e6, point, d, "");
        vm.stopPrank();
    }

    function test_LockWithoutAllowanceReverts() public {
        address poor = makeAddr("poor");
        deal(USDC, poor, 1e6);
        vm.prank(poor);
        vm.expectRevert(BiloaLock.TransferFailed.selector);
        lock.lock(payee, USDC, 1e6, point, block.timestamp + 5 minutes, "");
    }

    function test_ConstructorChecks() public {
        vm.expectRevert(BiloaLock.BadAddress.selector);
        new BiloaLock(address(0), fee, MAX_USDC, MAX_HYPE);
        vm.expectRevert(BiloaLock.BadAddress.selector);
        new BiloaLock(makeAddr("eoa"), fee, MAX_USDC, MAX_HYPE);
        vm.expectRevert(BiloaLock.BadAddress.selector);
        new BiloaLock(USDC, address(0), MAX_USDC, MAX_HYPE);
        vm.expectRevert(BiloaLock.BadAmount.selector);
        new BiloaLock(USDC, fee, 0, MAX_HYPE);
        vm.expectRevert(BiloaLock.BadAmount.selector);
        new BiloaLock(USDC, fee, MAX_USDC, 0);
        assertEq(lock.usdc(), USDC);
        assertEq(lock.feeRecipient(), fee);
        assertEq(lock.maxUsdc(), MAX_USDC);
        assertEq(lock.maxHype(), MAX_HYPE);
        assertEq(lock.FEE_BPS(), 3);
    }

    // --- accounting across many swaps ---

    /// Held balance must always equal open locks plus unsent fees, and every claimed unit goes to the
    /// payee or the fee recipient.
    function testFuzz_Accounting(uint64 seed, bool hype) public {
        address token = hype ? HYPE : USDC;
        uint256 cap = hype ? MAX_HYPE : MAX_USDC;
        uint256 open;
        uint256 claimed;
        uint256 cut;
        bytes32[] memory ids = new bytes32[](8);
        for (uint256 i; i < 8; ++i) {
            uint256 amount = bound(uint256(keccak256(abi.encode(seed, i))), 1, cap);
            vm.prank(payer);
            ids[i] =
                lock.lock{value: hype ? amount : 0}(payee, token, amount, point, block.timestamp + 5 minutes + i, "");
            open += amount;
        }
        // Claims first (fees sent midway), then the remaining locks expire and are refunded.
        for (uint256 pass; pass < 2; ++pass) {
            if (pass == 1) vm.warp(block.timestamp + 1 hours);
            for (uint256 i; i < 8; ++i) {
                bool claimIt = (seed >> i) & 1 == 1;
                if (claimIt != (pass == 0)) continue;
                (,,,,,, uint256 amount,) = lock.locks(ids[i]);
                if (claimIt) {
                    lock.claim(ids[i], secret);
                    claimed += amount;
                    cut += amount * 3 / 10_000;
                    if (i == 3 && lock.fees(token) != 0) lock.sendFees(token);
                } else {
                    lock.refund(ids[i]);
                }
                open -= amount;
                assertEq(_held(token), open + lock.fees(token));
            }
        }
        assertEq(_bal(token, payee) + _bal(token, fee) + lock.fees(token), claimed);
        assertEq(_bal(token, fee) + lock.fees(token), cut);
    }

    // --- signed locks and records ---

    function _sign(uint256 key, address from, address token, uint256 amount, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, lock.hashTerms(from, token, amount, point, deadline));
        return abi.encodePacked(r, s, v);
    }

    function _signedLock(address token, uint256 amount, uint256 deadline) internal returns (bytes32) {
        bytes memory sig = _sign(lpKey, payer, token, amount, deadline);
        vm.prank(payer);
        return lock.lock{value: token == HYPE ? amount : 0}(lp, token, amount, point, deadline, sig);
    }

    function _record(address who) internal view returns (uint64 claimed, uint64 expired, uint48 lastExpiry) {
        return lock.records(who);
    }

    function test_HashTermsIsEip712() public view {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("BiloaLock"),
                keccak256("1"),
                uint256(99_901),
                address(lock)
            )
        );
        bytes32 terms = keccak256(
            abi.encode(
                keccak256("Terms(address payer,address token,uint256 amount,address point,uint256 deadline)"),
                payer,
                USDC,
                uint256(7e6),
                point,
                uint256(1234)
            )
        );
        assertEq(lock.hashTerms(payer, USDC, 7e6, point, 1234), keccak256(abi.encodePacked("\x19\x01", domain, terms)));
    }

    function test_SignedLockCountsClaim() public {
        uint256 deadline = block.timestamp + 5 minutes;
        bytes32 id = keccak256(abi.encode(payer, lp, USDC, uint256(2e6), point, deadline));
        vm.expectEmit(address(lock));
        emit Locked(id, payer, lp, USDC, 2e6, point, deadline, true);
        assertEq(_signedLock(USDC, 2e6, deadline), id);
        (,,, bool signed,,,,) = lock.locks(id);
        assertTrue(signed);
        lock.claim(id, secret);
        (uint64 claimed, uint64 expired, uint48 last) = _record(lp);
        assertEq(claimed, 1);
        assertEq(expired, 0);
        assertEq(last, 0);
        assertEq(IERC20(USDC).balanceOf(lp), 2e6 - 2e6 * 3 / 10_000);
    }

    function test_SignedLockExpiryCounts() public {
        uint256 later = block.timestamp + 10 minutes;
        uint256 sooner = block.timestamp + 5 minutes;
        bytes32 a = _signedLock(HYPE, 1e18, later);
        bytes32 b = _signedLock(USDC, 1e6, sooner);
        vm.warp(later);
        lock.refund(a);
        (uint64 claimed, uint64 expired, uint48 last) = _record(lp);
        assertEq(expired, 1);
        assertEq(last, later);
        // An older deadline refunded afterwards keeps the latest expiry.
        lock.refund(b);
        (claimed, expired, last) = _record(lp);
        assertEq(claimed, 0);
        assertEq(expired, 2);
        assertEq(last, later);
    }

    function test_UnsignedLocksAreNotCounted() public {
        // Anyone can lock for any payee; without its signature nothing reaches its record.
        vm.startPrank(payer);
        bytes32 a = lock.lock(lp, USDC, 1, address(1), block.timestamp + 1, "");
        bytes32 b = lock.lock{value: 1e18}(lp, HYPE, 1e18, point, block.timestamp + 5 minutes, "");
        vm.stopPrank();
        lock.claim(b, secret);
        vm.warp(block.timestamp + 1);
        lock.refund(a);
        (uint64 claimed, uint64 expired, uint48 last) = _record(lp);
        assertEq(claimed + expired + last, 0);
    }

    function test_SignatureBindsTheTerms() public {
        uint256 d = block.timestamp + 5 minutes;
        bytes memory sig = _sign(lpKey, payer, USDC, 1e6, d);
        vm.startPrank(payer);
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 2e6, point, d, sig); // amount
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 1e6, address(1), d, sig); // point
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 1e6, point, d + 1, sig); // deadline
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock{value: 1e6}(lp, HYPE, 1e6, point, d, sig); // token
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(payee, USDC, 1e6, point, d, sig); // another payee
        vm.stopPrank();
        // Another payer cannot use it.
        deal(USDC, keeper, 1e6);
        vm.startPrank(keeper);
        IERC20(USDC).approve(address(lock), 1e6);
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 1e6, point, d, sig);
        vm.stopPrank();
        // A signature for another BiloaLock does not work here.
        BiloaLock other = new BiloaLock(USDC, fee, MAX_USDC, MAX_HYPE);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lpKey, other.hashTerms(payer, USDC, 1e6, point, d));
        vm.prank(payer);
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 1e6, point, d, abi.encodePacked(r, s, v));
        // The right one works once.
        vm.prank(payer);
        lock.lock(lp, USDC, 1e6, point, d, sig);
        vm.prank(payer);
        vm.expectRevert(BiloaLock.Exists.selector);
        lock.lock(lp, USDC, 1e6, point, d, sig);
    }

    function test_SignatureFormat() public {
        uint256 d = block.timestamp + 5 minutes;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lpKey, lock.hashTerms(payer, USDC, 1e6, point, d));
        vm.startPrank(payer);
        // The same signature with high s is refused.
        bytes32 highS = bytes32(N - uint256(s));
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 1e6, point, d, abi.encodePacked(r, highS, v == 27 ? uint8(28) : uint8(27)));
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 1e6, point, d, abi.encodePacked(r, s, v + 2));
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 1e6, point, d, abi.encodePacked(r, s));
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 1e6, point, d, abi.encodePacked(r, s, v, uint8(0)));
        vm.expectRevert(BiloaLock.BadSignature.selector);
        lock.lock(lp, USDC, 1e6, point, d, abi.encodePacked(bytes32(0), bytes32(0), uint8(27)));
        lock.lock(lp, USDC, 1e6, point, d, abi.encodePacked(r, s, v));
        vm.stopPrank();
    }

    function test_PayeeCannotSignItsOwnLock() public {
        uint256 d = block.timestamp + 5 minutes;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lpKey, lock.hashTerms(lp, HYPE, 1e18, point, d));
        vm.deal(lp, 1e18);
        vm.prank(lp);
        vm.expectRevert(BiloaLock.BadAddress.selector);
        lock.lock{value: 1e18}(lp, HYPE, 1e18, point, d, abi.encodePacked(r, s, v));
    }

    function test_SignedLockLeavesTimeToClaim() public {
        uint256 d = block.timestamp + 2 minutes - 1;
        bytes memory sig = _sign(lpKey, payer, USDC, 1e6, d);
        vm.prank(payer);
        vm.expectRevert(BiloaLock.BadDeadline.selector);
        lock.lock(lp, USDC, 1e6, point, d, sig);
        assertEq(lock.MIN_CLAIM_WINDOW(), 2 minutes);
        _signedLock(USDC, 1e6, block.timestamp + 2 minutes);
    }
}
