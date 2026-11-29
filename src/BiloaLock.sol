// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title BiloaLock
/// @notice Holds one side of an atomic swap. The payee is paid only by revealing the secret t
/// whose point T = t*G was fixed at lock time; after the deadline the payer takes the funds back.
/// A lock the payee signed counts toward the payee's record: claimed, or left to expire.
/// No owner, no upgrade path, fee and caps fixed at deploy.
contract BiloaLock {
    uint256 public constant FEE_BPS = 3;
    uint256 public constant MAX_WINDOW = 1 hours;
    /// @notice Time a signed lock leaves its payee to claim, so a late lock is never the payee's failure.
    uint256 public constant MIN_CLAIM_WINDOW = 2 minutes;
    bytes32 public constant TERMS_TYPEHASH =
        keccak256("Terms(address payer,address token,uint256 amount,address point,uint256 deadline)");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    // secp256k1 group order and generator x; the generator's y is even, so its recovery id is 27.
    uint256 private constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    uint256 private constant HALF_N = N / 2;
    uint256 private constant GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798;

    address public immutable usdc;
    address public immutable feeRecipient;
    uint256 public immutable maxUsdc;
    uint256 public immutable maxHype;

    enum State {
        None,
        Locked,
        Claimed,
        Refunded
    }

    struct Lock {
        address payer;
        uint48 deadline;
        State state;
        bool signed;
        address payee;
        address token;
        uint256 amount;
        address point;
    }

    /// @notice Signed locks per payee: claimed, expired (refunded after the deadline) and the
    /// deadline of the latest expired one.
    struct Record {
        uint64 claimed;
        uint64 expired;
        uint48 lastExpiry;
    }

    mapping(bytes32 id => Lock) public locks;
    mapping(address token => uint256) public fees;
    mapping(address payee => Record) public records;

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

    error BadAddress();
    error UnsupportedToken();
    error BadAmount();
    error OverCap();
    error BadDeadline();
    error Exists();
    error NotLocked();
    error Expired();
    error NotExpired();
    error BadSecret();
    error BadSignature();
    error TransferFailed();

    constructor(address usdc_, address feeRecipient_, uint256 maxUsdc_, uint256 maxHype_) {
        if (usdc_.code.length == 0 || feeRecipient_ == address(0)) revert BadAddress();
        if (maxUsdc_ == 0 || maxHype_ == 0) revert BadAmount();
        usdc = usdc_;
        feeRecipient = feeRecipient_;
        maxUsdc = maxUsdc_;
        maxHype = maxHype_;
    }

    /// @notice Locks `amount` of `token` (address(0) = HYPE) for `payee`, claimable with the
    /// secret behind `point` (the address of T) until `deadline`. `payeeSig` is empty, or the
    /// payee's EIP-712 signature of these terms; only a signed lock counts toward its record.
    function lock(
        address payee,
        address token,
        uint256 amount,
        address point,
        uint256 deadline,
        bytes calldata payeeSig
    ) external payable returns (bytes32 id) {
        if (payee == address(0) || payee == address(this) || point == address(0)) {
            revert BadAddress();
        }
        if (amount == 0) revert BadAmount();
        if (deadline <= block.timestamp || deadline > block.timestamp + MAX_WINDOW) revert BadDeadline();
        bool signed = payeeSig.length != 0;
        if (signed) {
            // A payee cannot credit itself with its own locks.
            if (payee == msg.sender) revert BadAddress();
            if (deadline < block.timestamp + MIN_CLAIM_WINDOW) revert BadDeadline();
            if (_signer(hashTerms(msg.sender, token, amount, point, deadline), payeeSig) != payee) {
                revert BadSignature();
            }
        }

        if (token == address(0)) {
            if (msg.value != amount) revert BadAmount();
            if (amount > maxHype) revert OverCap();
        } else if (token == usdc) {
            if (msg.value != 0) revert BadAmount();
            if (amount > maxUsdc) revert OverCap();
        } else {
            revert UnsupportedToken();
        }

        id = keccak256(abi.encode(msg.sender, payee, token, amount, point, deadline));
        if (locks[id].state != State.None) revert Exists();
        // deadline <= block.timestamp + MAX_WINDOW, so it fits in uint48.
        // forge-lint: disable-next-line(unsafe-typecast)
        locks[id] = Lock(msg.sender, uint48(deadline), State.Locked, signed, payee, token, amount, point);

        if (token != address(0)) {
            uint256 before = IERC20(token).balanceOf(address(this));
            _call(token, abi.encodeCall(IERC20.transferFrom, (msg.sender, address(this), amount)));
            if (IERC20(token).balanceOf(address(this)) - before != amount) revert BadAmount();
        }

        emit Locked(id, msg.sender, payee, token, amount, point, deadline, signed);
    }

    /// @notice Pays the payee, minus the fee, and publishes the secret. Anyone may call it.
    function claim(bytes32 id, uint256 secret) external {
        Lock storage l = locks[id];
        if (l.state != State.Locked) revert NotLocked();
        if (block.timestamp >= l.deadline) revert Expired();
        if (pointOf(secret) != l.point) revert BadSecret();

        l.state = State.Claimed;
        if (l.signed) ++records[l.payee].claimed;
        uint256 fee = l.amount * FEE_BPS / 10_000;
        fees[l.token] += fee;
        _send(l.token, l.payee, l.amount - fee);

        emit Claimed(id, secret, fee);
    }

    /// @notice Returns the full amount to the payer after the deadline. Anyone may call it.
    function refund(bytes32 id) external {
        Lock storage l = locks[id];
        if (l.state != State.Locked) revert NotLocked();
        if (block.timestamp < l.deadline) revert NotExpired();

        l.state = State.Refunded;
        if (l.signed) {
            Record storage r = records[l.payee];
            ++r.expired;
            if (l.deadline > r.lastExpiry) r.lastExpiry = l.deadline;
        }
        _send(l.token, l.payer, l.amount);

        emit Refunded(id);
    }

    /// @notice Sends the fees collected in `token` to the fee recipient. Anyone may call it.
    function sendFees(address token) external {
        uint256 amount = fees[token];
        if (amount == 0) revert BadAmount();
        fees[token] = 0;
        _send(token, feeRecipient, amount);
        emit FeesSent(token, amount);
    }

    /// @notice EIP-712 digest of the terms a payee signs for a lock by `payer`.
    function hashTerms(address payer, address token, uint256 amount, address point, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("BiloaLock"), keccak256("1"), block.chainid, address(this))
        );
        bytes32 terms = keccak256(abi.encode(TERMS_TYPEHASH, payer, token, amount, point, deadline));
        return keccak256(abi.encodePacked("\x19\x01", domain, terms));
    }

    /// @notice Address of secret*G, computed with the ecrecover precompile:
    /// recovering with r = G.x, s = secret*G.x and hash 0 yields secret*G.
    function pointOf(uint256 secret) public pure returns (address) {
        if (secret == 0 || secret >= N) revert BadSecret();
        return ecrecover(bytes32(0), 27, bytes32(GX), bytes32(mulmod(secret, GX, N)));
    }

    /// Signer of a 65-byte (r, s, v) signature with low s; address(0) for any other signature.
    function _signer(bytes32 digest, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > HALF_N || (v != 27 && v != 28)) return address(0);
        return ecrecover(digest, v, r, s);
    }

    function _send(address token, address to, uint256 amount) private {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _call(token, abi.encodeCall(IERC20.transfer, (to, amount)));
        }
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
